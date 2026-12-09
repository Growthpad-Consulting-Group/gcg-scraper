import { inngest } from "@/features/scraping/api/inngest-client";
import { createServerSupabaseClient } from "@/shared/lib/supabase/server";
import { getRunStatus, getDatasetItems, abortRun } from "./apify";
import { startRedditSearch } from "./apifyReddit";
import { isJobCanceled } from "@/features/scraping/api/jobStatus";
import { APIFY_MAX_POLLS, APIFY_POLL_INTERVAL } from "./apify-polling";

export const runRedditScrapeJob = inngest.createFunction(
  { id: "run-reddit-scrape-job", retries: 1, triggers: { event: "leads/reddit.queued" } },
  async ({ event, step }) => {
    const { jobId, searchQuery, maxResults } = event.data as { jobId: string; searchQuery: string; maxResults?: number };
    const supabase = createServerSupabaseClient();

    await step.run("mark-running", async () => {
      await supabase.from("scrape_jobs").update({ status: "running", progress: { stage: "starting" } }).eq("id", jobId).neq("status", "canceled");
    });

    try {
      const { runId, datasetId, apiKey } = await step.run("start-apify-run", () => (maxResults ? startRedditSearch(searchQuery, maxResults) : startRedditSearch(searchQuery)));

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

      const posts = await step.run("fetch-dataset", () => getDatasetItems(datasetId, apiKey));

      const inserted = await step.run("save-leads", async () => {
        const postsOnly = posts.filter((p: any) => p.dataType === "post" || p.title);
        if (postsOnly.length === 0) return 0;
        const rows = postsOnly.map((post: any) => ({
          job_id: jobId,
          title: post.title,
          subreddit: post.parsedCommunityName || post.communityName || null,
          author: post.username || null,
          post_url: post.url || post.link || null,
          upvotes: post.upVotes ?? null,
          num_comments: post.numberOfComments ?? null,
          posted_at: post.createdAt || null,
          matched_keyword: searchQuery,
          search_query: searchQuery,
          raw: post,
        }));
        const { error } = await supabase.from("reddit_leads").insert(rows);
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
      // Same fix as the sibling GMB/LinkedIn lead jobs — an exception before or during the run
      // otherwise leaves the job stuck at "running" forever (confirmed live as a real failure
      // mode on run-gmb-scrape.ts).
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
