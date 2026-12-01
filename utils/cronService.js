import cron from 'node-cron';
import MeetCronConfig from '../models/MeetCronConfig.js';
import Batch from '../models/Batch.js';
import { syncMeetingsForBatches } from './zoomService.js';

const IST_TIMEZONE = 'Asia/Kolkata';
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const RUNNING_LOCK_TIMEOUT_MS = 15 * 60 * 1000;

let activeCronTask = null;

/**
 * Extract calendar year, month (1-12), and day (1-31) in IST (Asia/Kolkata)
 */
export const getISTDateParts = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(date));

  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = parseInt(part.value, 10);
    }
  }

  return {
    year: map.year,
    month: map.month,
    day: map.day
  };
};

/**
 * Whole calendar days elapsed between two dates in IST (Asia/Kolkata)
 */
export const getISTDayDiff = (fromDate, toDate = new Date()) => {
  const from = getISTDateParts(fromDate);
  const to = getISTDateParts(toDate);
  const fromUtcMidnight = Date.UTC(from.year, from.month - 1, from.day);
  const toUtcMidnight = Date.UTC(to.year, to.month - 1, to.day);
  return Math.floor((toUtcMidnight - fromUtcMidnight) / MS_PER_DAY);
};

/**
 * Day of week (0: Sun .. 6: Sat) in IST (Asia/Kolkata)
 */
export const getISTWeekday = (date = new Date()) => {
  const { year, month, day } = getISTDateParts(date);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
};

/**
 * Parse "HH:mm" string safely (supports 00:00 through 23:59)
 */
const parseRunTime = (runTime = '02:00') => {
  const [hourStr, minStr] = String(runTime || '02:00').split(':');
  const parsedHour = parseInt(hourStr, 10);
  const parsedMinute = parseInt(minStr, 10);
  const hour = Number.isFinite(parsedHour) && parsedHour >= 0 && parsedHour <= 23 ? parsedHour : 2;
  const minute = Number.isFinite(parsedMinute) && parsedMinute >= 0 && parsedMinute <= 59 ? parsedMinute : 0;
  return { hour, minute };
};

/**
 * Build a JS Date corresponding to a specific IST wall-clock date/time
 */
const buildISTDate = (year, month, day, hour, minute) => {
  return new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0) - IST_OFFSET_MS);
};

/**
 * Resolve the anchor timestamp of the last successful link generation.
 * Falls back to lastRunAt on legacy records created before lastGeneratedAt existed.
 */
export const getAnchorGeneratedDate = (config) => {
  if (!config) return null;
  if (config.lastGeneratedAt) {
    return new Date(config.lastGeneratedAt);
  }
  if (
    config.lastRunAt &&
    (config.lastRunStatus === 'success' || config.lastRunStatus === 'partial') &&
    Array.isArray(config.lastRunResults) &&
    config.lastRunResults.some(r => r.status === 'success')
  ) {
    return new Date(config.lastRunAt);
  }
  return null;
};

/**
 * Compute the next expected scheduled run Date (in UTC, representing IST runTime)
 */
export const getNextScheduledRunAt = (config, now = new Date()) => {
  if (!config || !config.enabled) return null;

  const { hour, minute } = parseRunTime(config.runTime);
  const nowParts = getISTDateParts(now);
  const todayRunAt = buildISTDate(nowParts.year, nowParts.month, nowParts.day, hour, minute);
  const tomorrowRunAt = buildISTDate(nowParts.year, nowParts.month, nowParts.day + 1, hour, minute);

  const scheduleType = config.scheduleType || 'daily';
  const anchorDate = getAnchorGeneratedDate(config);

  if (scheduleType === 'interval' || scheduleType === 'daily') {
    const intervalDays = scheduleType === 'interval'
      ? Math.max(1, parseInt(config.refreshIntervalDays, 10) || 1)
      : 1;

    if (!anchorDate) {
      return todayRunAt > now ? todayRunAt : tomorrowRunAt;
    }

    const anchorParts = getISTDateParts(anchorDate);
    const targetRunAt = buildISTDate(
      anchorParts.year,
      anchorParts.month,
      anchorParts.day + intervalDays,
      hour,
      minute
    );

    if (targetRunAt > now) {
      return targetRunAt;
    }

    // Target day is today or overdue (catch-up): next daily tick
    return todayRunAt > now ? todayRunAt : tomorrowRunAt;
  }

  if (scheduleType === 'selective_days') {
    const runDays = Array.isArray(config.runDays) && config.runDays.length > 0
      ? config.runDays
      : [0, 1, 2, 3, 4, 5, 6];
    const generatedToday = anchorDate ? getISTDayDiff(anchorDate, now) <= 0 : false;

    for (let offset = 0; offset <= 7; offset++) {
      const candidate = buildISTDate(nowParts.year, nowParts.month, nowParts.day + offset, hour, minute);
      if (offset === 0 && (generatedToday || candidate <= now)) continue;
      if (runDays.includes(getISTWeekday(candidate))) {
        return candidate;
      }
    }
  }

  return null;
};

/**
 * Determine whether an automated scheduled sync is due right now
 */
export const shouldRunScheduledJob = (config, now = new Date()) => {
  if (!config) {
    return { shouldRun: false, reason: 'Cron configuration not found.' };
  }

  if (!config.enabled) {
    return { shouldRun: false, reason: 'Cron auto-generation is disabled.' };
  }

  if (
    config.lastRunStatus === 'running' &&
    config.lastRunAt &&
    now.getTime() - new Date(config.lastRunAt).getTime() < RUNNING_LOCK_TIMEOUT_MS
  ) {
    return { shouldRun: false, reason: 'A meeting generation job is already in progress.' };
  }

  const scheduleType = config.scheduleType || 'daily';
  const anchorDate = getAnchorGeneratedDate(config);

  if (scheduleType === 'interval') {
    const intervalDays = Math.max(1, parseInt(config.refreshIntervalDays, 10) || 1);

    if (!anchorDate) {
      return {
        shouldRun: true,
        reason: 'No previous link generation recorded; running initial sync.'
      };
    }

    const elapsedDays = getISTDayDiff(anchorDate, now);
    if (elapsedDays < intervalDays) {
      return {
        shouldRun: false,
        reason: `Interval not reached (${elapsedDays} of ${intervalDays} day(s) elapsed since last generated day).`,
        elapsedDays,
        intervalDays
      };
    }

    return {
      shouldRun: true,
      reason: `Interval reached (${elapsedDays} of ${intervalDays} day(s) elapsed since last generated day).`,
      elapsedDays,
      intervalDays
    };
  }

  if (scheduleType === 'selective_days') {
    const todayWeekday = getISTWeekday(now);
    const runDays = Array.isArray(config.runDays) && config.runDays.length > 0
      ? config.runDays
      : [0, 1, 2, 3, 4, 5, 6];

    if (!runDays.includes(todayWeekday)) {
      return {
        shouldRun: false,
        reason: `Today (IST weekday ${todayWeekday}) is not in configured runDays.`
      };
    }

    if (anchorDate && getISTDayDiff(anchorDate, now) <= 0) {
      return {
        shouldRun: false,
        reason: 'Links were already generated today (IST).'
      };
    }

    return { shouldRun: true, reason: 'Scheduled selective day matched.' };
  }

  // Default: daily
  if (anchorDate && getISTDayDiff(anchorDate, now) <= 0) {
    return {
      shouldRun: false,
      reason: 'Links were already generated today (IST).'
    };
  }

  return { shouldRun: true, reason: 'Scheduled daily run due.' };
};

/**
 * Execute meeting generation logic based on config
 * @param {Object} options
 * @param {boolean} options.isManual - If true, bypasses schedule interval and day-of-week restrictions
 * @param {Array} options.batchIdsOverride - Optional list of specific batch IDs to sync
 * @param {boolean} options.enforceSchedule - If true (and !isManual), verifies config schedule & lastGeneratedAt before generating
 */
export const runMeetingGenerationJob = async (options = {}) => {
  const { isManual = false, batchIdsOverride = null, enforceSchedule = false } = options;
  const config = await MeetCronConfig.findOne() || await MeetCronConfig.create({});

  if (!isManual && enforceSchedule) {
    const decision = shouldRunScheduledJob(config);
    if (!decision.shouldRun) {
      const nextRunAt = getNextScheduledRunAt(config);
      console.log(`[MeetCron] Skipped scheduled run: ${decision.reason}${nextRunAt ? ` Next run: ${nextRunAt.toISOString()}` : ''}`);
      return {
        skipped: true,
        reason: decision.reason,
        nextRunAt,
        lastGeneratedAt: getAnchorGeneratedDate(config)
      };
    }
  }

  config.lastRunAt = new Date();
  config.lastRunStatus = 'running';
  await config.save();

  try {
    const todayDay = getISTWeekday(new Date()); // 0: Sun, 1: Mon, ... (IST)

    let targetBatchQuery = {};

    if (batchIdsOverride && batchIdsOverride.length > 0) {
      targetBatchQuery._id = { $in: batchIdsOverride };
    } else if (config.scope === 'selective' && config.batchIds && config.batchIds.length > 0) {
      targetBatchQuery._id = { $in: config.batchIds };
    }

    const batches = await Batch.find(targetBatchQuery);

    if (batches.length === 0) {
      config.lastRunStatus = 'failed';
      config.lastRunSummary = config.scope === 'selective'
        ? 'No batches selected in saved configuration. Please select batches under "Selective Batches" and save.'
        : 'No batches found in the LMS to sync.';
      config.lastRunResults = [];
      await config.save();
      return { total: 0, successful: 0, failed: 0, summary: config.lastRunSummary, details: [] };
    }

    // For manual triggers and interval-based schedules (e.g. every Nth calendar day),
    // generate for all targeted batches regardless of working days or batch weekdays.
    const ignoreWeekdayFilter = isManual || config.scheduleType === 'interval';
    const eligibleBatches = ignoreWeekdayFilter
      ? batches
      : batches.filter(b => {
          if (!b.weekdays || b.weekdays.length === 0) return true;
          return b.weekdays.includes(todayDay);
        });

    if (eligibleBatches.length === 0) {
      config.lastRunStatus = 'success';
      config.lastRunSummary = `No batches scheduled for today (IST Day ${todayDay}).`;
      config.lastRunResults = [];
      await config.save();
      return { total: 0, successful: 0, failed: 0, summary: config.lastRunSummary, details: [] };
    }

    const batchIdsToSync = eligibleBatches.map(b => b._id);
    const results = await syncMeetingsForBatches(batchIdsToSync, config.linkMode || 'single_shared');

    config.lastRunStatus = results.failed === 0 ? 'success' : (results.successful > 0 ? 'partial' : 'failed');
    config.lastRunSummary = `Generated ${results.successful} / ${results.total} meetings successfully (${results.failed} failed).`;
    config.lastRunResults = results.details || [];

    // Advance lastGeneratedAt only when at least one meeting was actually generated
    if (results.successful > 0) {
      config.lastGeneratedAt = new Date();
    }

    await config.save();

    const nextRunAt = getNextScheduledRunAt(config);
    console.log(`[MeetCron] Job completed: ${config.lastRunSummary}${nextRunAt ? ` Next scheduled run: ${nextRunAt.toISOString()}` : ''}`);
    return {
      ...results,
      summary: config.lastRunSummary,
      lastGeneratedAt: config.lastGeneratedAt,
      nextRunAt
    };
  } catch (error) {
    config.lastRunStatus = 'failed';
    config.lastRunSummary = `Error: ${error.message}`;
    config.lastRunResults = [];
    await config.save();
    console.error(`[MeetCron] Job failed:`, error);
    throw error;
  }
};

/**
 * Initialize or reschedule cron based on database configuration
 */
export const reloadCron = async () => {
  if (activeCronTask) {
    activeCronTask.stop();
    activeCronTask = null;
    console.log('[MeetCron] Existing cron task stopped.');
  }

  let config = await MeetCronConfig.findOne();
  if (!config) {
    config = await MeetCronConfig.create({});
  }

  if (!config.enabled) {
    console.log('[MeetCron] Auto-generation cron is disabled.');
    return;
  }

  // Parse time "HH:mm" in IST (Asia/Kolkata)
  const { hour, minute } = parseRunTime(config.runTime);

  // For 'interval' and 'daily', tick daily at runTime IST and evaluate exact elapsed
  // calendar days since lastGeneratedAt inside runMeetingGenerationJob (instead of
  // cron's day-of-month "*/N" which resets on the 1st of every month).
  let cronExpression = `${minute} ${hour} * * *`;

  if (config.scheduleType === 'selective_days') {
    if (config.runDays && config.runDays.length > 0 && config.runDays.length < 7) {
      cronExpression = `${minute} ${hour} * * ${config.runDays.join(',')}`;
    }
  }

  const nextRunAt = getNextScheduledRunAt(config);
  console.log(
    `[MeetCron] Scheduling auto-generation cron (${config.scheduleType}, interval=${config.refreshIntervalDays}d): "${cronExpression}" (${IST_TIMEZONE})${nextRunAt ? ` | Next due: ${nextRunAt.toISOString()}` : ''}`
  );

  activeCronTask = cron.schedule(
    cronExpression,
    async () => {
      console.log(`[MeetCron] Daily trigger fired at ${config.runTime || '02:00'} IST (scheduleType=${config.scheduleType})...`);
      await runMeetingGenerationJob({ isManual: false, enforceSchedule: true });
    },
    {
      timezone: IST_TIMEZONE
    }
  );
};

/**
 * Initial boot function to run on server start
 */
export const initMeetCron = async () => {
  try {
    await reloadCron();
  } catch (err) {
    console.error('[MeetCron] Failed to initialize cron scheduler:', err);
  }
};
