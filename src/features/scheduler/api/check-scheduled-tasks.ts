import { inngest } from "@/features/scraping/api/inngest-client";
import { createServerSupabaseClient } from "@/shared/lib/supabase/server";
import { startTaskRun } from "./startTaskRun";
import { nextRunAt } from "../lib/frequency";

export function isDue(task: { frequency: string | null; last_run: string | null; run_time?: string | null }): boolean {
  return nextRunAt(task).getTime() <= Date.now();
}

/**
 * Runs every 30 minutes. The shortest task frequency is hourly, so a 15-minute sweep only
 * found nothing to do three quarters of the time.
 */
export const SWEEP_CRON = "*/30 * * * *";

/**
 * Starts at most this many due tasks per sweep. Tasks that are due at the same time (they
 * share a schedule or were created together) used to start in one burst. The rest stay due
 * and start on the next sweep, oldest first, so none are starved.
 */
export const MAX_STARTS_PER_SWEEP = 5;

/**
 * The only thing that makes "Scheduler" actually schedule anything — previously `frequency` was
 * stored and displayed but nothing ever read it. Starts enabled tasks whose interval has elapsed
 * since their last_run, spreading the starts across sweeps.
 */
export const checkScheduledTasksJob = inngest.createFunction(
  { id: "check-scheduled-tasks", retries: 0, triggers: { cron: SWEEP_CRON } },
  async ({ step }) => {
    const supabase = createServerSupabaseClient();

    const { data: tasks, error } = await step.run("fetch-enabled-tasks", async () => {
      return supabase
        .from("scheduled_tasks")
        .select("task_id, name, tender_type, search_terms, countries, linkedin_search_phrases, website_scope, frequency, run_time, last_run")
        .eq("is_enabled", true);
    });
    if (error) throw error;

    const dueAll = (tasks || [])
      .filter(isDue)
      .sort((a, b) => nextRunAt(a).getTime() - nextRunAt(b).getTime());
    const due = dueAll.slice(0, MAX_STARTS_PER_SWEEP);

    let started = 0;
    for (const task of due) {
      await step.run(`start-task-${task.task_id}`, async () => {
        await startTaskRun(supabase, task);
      });
      started += 1;
    }

    return { checked: (tasks || []).length, started, deferred: dueAll.length - started };
  }
);
