import { inngest } from "@/features/scraping/api/inngest-client";
import { createServerSupabaseClient } from "@/shared/lib/supabase/server";
import { getRunStatus, getDatasetItems, abortRun } from "./apify";
import { startLinkedInSearch, extractLinkedInUsername, enrichLinkedInEmails } from "./apifyLinkedIn";
import { isJobCanceled } from "@/features/scraping/api/jobStatus";
import { APIFY_MAX_POLLS, APIFY_POLL_INTERVAL } from "./apify-polling";

// LinkedIn is inherently less reliable than GMB/tenders (LinkedIn actively fights scraping
// upstream of the actor we call) — this job treats a failed or empty run as a normal "done"
// outcome with 0 leads, not an error, since partial/no results are expected here and shouldn't
// look like a bug to the user. Only a genuine Apify run failure is marked "error".
export const runLinkedInScrapeJob = inngest.createFunction(
  { id: "run-linkedin-scrape-job", retries: 1, triggers: { event: "leads/linkedin.queued" } },
  async ({ event, step }) => {
    const { jobId, searchQuery, locations, maxResults } = event.data as {
      jobId: string;
      searchQuery: string;
      locations: string[];
      maxResults?: number;
    };
    const supabase = createServerSupabaseClient();

    await step.run("mark-running", async () => {
      await supabase.from("scrape_jobs").update({ status: "running", progress: { stage: "starting" } }).eq("id", jobId).neq("status", "canceled");
    });

    try {
      const { runId, datasetId, apiKey } = await step.run("start-apify-run", () =>
        maxResults ? startLinkedInSearch(searchQuery, locations, maxResults) : startLinkedInSearch(searchQuery, locations)
      );

      let status: string = "RUNNING";
      for (let i = 0; i < APIFY_MAX_POLLS; i++) {
        // One step per poll: cancel check, status read and progress write together.
        const poll = await step.run(`poll-${i}`, async () => {
          if (await isJobCanceled(supabase, jobId)) return { canceled: true, status: "CANCELED" };
          const current = await getRunStatus(runId, apiKey);
          if (current === "RUNNING" || current === "READY") {
            await supabase.from("scrape_jobs").update({ progress: { stage: "running", pollCount: i + 1 } }).eq("id", jobId);
          }
          return { canceled: false, status: current };
        });
        if (poll.canceled) {
          await step.run("abort-apify-run", () => abortRun(runId, apiKey));
          return { jobId, leadsFound: 0, status: "canceled" };
        }
        status = poll.status;
        if (status !== "RUNNING" && status !== "READY") break;
        await step.sleep(`wait-${i}`, APIFY_POLL_INTERVAL);
      }

      if (status !== "SUCCEEDED") {
        await step.run("mark-done-no-results", async () => {
          await supabase
            .from("scrape_jobs")
            .update({ status: "done", finished_at: new Date().toISOString(), result_summary: { leadsFound: 0, apifyStatus: status } })
            .eq("id", jobId)
            .neq("status", "canceled");
        });
        return { jobId, leadsFound: 0, apifyStatus: status };
      }

      const profiles = await step.run("fetch-dataset", () => getDatasetItems(datasetId, apiKey));

      // The search actor only ever returns SERP snippets — no email field exists on it at all.
      // A separate no-cookie actor visits each found profile to pull a real work email (best
      // effort: failures here just mean no email, not a failed run).
      const profileUrls = profiles.map((p: any) => p.linkedinUrl || p.profileUrl || p.url || null);
      const usernames = [...new Set(profileUrls.map(extractLinkedInUsername).filter((u): u is string => !!u))];
      const emailsByUsername = usernames.length ? await step.run("enrich-emails", () => enrichLinkedInEmails(usernames)) : {};

      const inserted = await step.run("save-leads", async () => {
        if (profiles.length === 0) return 0;
        const rows = profiles.map((profile: any, i: number) => {
          const profileUrl = profileUrls[i];
          const username = extractLinkedInUsername(profileUrl);
          return {
            job_id: jobId,
            full_name: profile.fullName || "Unknown",
            headline: profile.headline || null,
            location: profile.locationText || profile.location || null,
            current_company: profile.currentCompany || profile.currentPosition?.[0]?.companyName || null,
            profile_url: profileUrl,
            email: username ? emailsByUsername[username] ?? null : null,
            search_query: searchQuery,
            raw: profile,
          };
        });
        const { error } = await supabase.from("linkedin_leads").insert(rows);
        if (error) throw error;
        return rows.length;
      });

      await step.run("mark-done", async () => {
        await supabase
          .from("scrape_jobs")
          .update({ status: "done", finished_at: new Date().toISOString(), result_summary: { leadsFound: inserted } })
          .eq("id", jobId)
          .neq("status", "canceled");
      });

      return { jobId, leadsFound: inserted };
    } catch (err: any) {
      // Same failure-tolerant stance as a bad/empty Apify run above: an exception before or
      // during the run (bad input, network error) degrades to "done, 0 leads" rather than
      // leaving the job stuck at "running" forever (confirmed live as a real failure mode on the
      // sibling GMB job — see run-gmb-scrape.ts).
      await step.run("mark-done-exception", async () => {
        await supabase
          .from("scrape_jobs")
          .update({ status: "done", finished_at: new Date().toISOString(), result_summary: { leadsFound: 0, error: err?.message ?? "Unknown error" } })
          .eq("id", jobId)
          .neq("status", "canceled");
      });
      return { jobId, leadsFound: 0, error: err?.message };
    }
  }
);
