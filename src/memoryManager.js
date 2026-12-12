import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';
import { supabase } from './services/supabaseClient.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const SUMMARY_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
export const TODAY_CHAT_LIMIT = 25;
export const GROUP_CHAT_LIMIT = 15;
const COMPACTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

const inFlightCompactions = new Map();
const lastCompactedDateByUser = new Map();

/**
 * Returns the current date string (YYYY-MM-DD) in WIB (Asia/Jakarta).
 * @param {Date} [date]
 * @returns {string}
 */
export function getWibDateStr(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
  }).format(date);
}

/**
 * Computes the ISO 8601 week key (YYYY-Www) from a YYYY-MM-DD date string.
 * @param {string} dateStr
 * @returns {string}
 */
export function getIsoWeekKey(dateStr) {
  const date = new Date(`${dateStr}T00:00:00Z`);
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((date - yearStart) / 86400000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Derives the primary YYYY-MM month key from an ISO week key (using its Thursday).
 * @param {string} weekKey
 * @returns {string}
 */
function getMonthKeyFromIsoWeek(weekKey) {
  const match = String(weekKey).match(/^(\d{4})-W(\d{2})$/);
  if (!match) return '';
  const year = Number(match[1]);
  const week = Number(match[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const week1Thursday = new Date(jan4);
  week1Thursday.setUTCDate(jan4.getUTCDate() + (4 - jan4Day));
  const targetThursday = new Date(week1Thursday);
  targetThursday.setUTCDate(week1Thursday.getUTCDate() + (week - 1) * 7);
  return `${targetThursday.getUTCFullYear()}-${String(targetThursday.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Extracts YYYY-MM from YYYY-MM-DD.
 * @param {string} dateStr
 * @returns {string}
 */
function getMonthKey(dateStr) {
  return String(dateStr || '').slice(0, 7);
}

/**
 * Summarizes text using Gemini into concise bullet points.
 * @param {string} prompt
 * @returns {Promise<string>}
 */
async function generateSummaryText(prompt) {
  if (!process.env.GEMINI_API_KEY) return '';
  const response = await ai.models.generateContent({
    model: SUMMARY_MODEL,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
  });
  return (response.text || '').trim();
}

/**
 * Saves one chat message to Layer 1 (`chat_messages`) isolated by phone_number.
 * @param {string} phoneNumber
 * @param {'user'|'model'} role
 * @param {string} content
 * @param {string} [dateStr]
 * @returns {Promise<void>}
 */
export async function saveChatMessage(phoneNumber, role, content, dateStr = getWibDateStr()) {
  if (!phoneNumber || !content) return;
  const { error } = await supabase.from('chat_messages').insert({
    phone_number: phoneNumber,
    date_str: dateStr,
    role,
    content: String(content),
  });

  if (error) {
    throw new Error(`Gagal menyimpan chat_messages: ${error.message}`);
  }
}

/**
 * Loads only today's (WIB) chat history for a user (max 25 messages) formatted for Gemini `contents`.
 * @param {string} phoneNumber
 * @param {number} [limit=25]
 * @returns {Promise<Array<{ role: 'user'|'model', parts: Array<{ text: string }> }>>}
 */
export async function getTodayChatHistory(phoneNumber, limit = TODAY_CHAT_LIMIT) {
  if (!phoneNumber) return [];
  const todayWib = getWibDateStr();

  const { data, error } = await supabase
    .from('chat_messages')
    .select('role, content, created_at, id')
    .eq('phone_number', phoneNumber)
    .eq('date_str', todayWib)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);

  if (error) {
    throw new Error(`Gagal membaca chat_messages hari ini: ${error.message}`);
  }

  const chronological = [...(data || [])].reverse();
  const firstUserIdx = chronological.findIndex((row) => row.role === 'user');
  if (firstUserIdx === -1) return [];

  return chronological.slice(firstUserIdx).map((row) => ({
    role: row.role === 'model' ? 'model' : 'user',
    parts: [{ text: row.content }],
  }));
}

/**
 * Upserts a permanent core fact for a specific user into `user_facts`.
 * @param {string} phoneNumber
 * @param {string} factKey
 * @param {string} factValue
 * @returns {Promise<{ phone_number: string, fact_key: string, fact_value: string }>}
 */
export async function saveUserFact(phoneNumber, factKey, factValue) {
  const cleanKey = String(factKey || '').trim().toLowerCase().replace(/\s+/g, '_');
  const cleanVal = String(factValue || '').trim();
  if (!phoneNumber || String(phoneNumber).startsWith('group_')) {
    throw new Error('phoneNumber tidak valid untuk penyimpanan fakta pribadi.');
  }
  if (!cleanKey || !cleanVal) {
    throw new Error('fact_key dan fact_value wajib diisi.');
  }

  const { error } = await supabase.from('user_facts').upsert(
    {
      phone_number: phoneNumber,
      fact_key: cleanKey,
      fact_value: cleanVal,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'phone_number,fact_key' }
  );

  if (error) {
    throw new Error(`Gagal menyimpan user_facts: ${error.message}`);
  }

  return { phone_number: phoneNumber, fact_key: cleanKey, fact_value: cleanVal };
}

/**
 * Loads Layer 2 summaries (last 7 daily, latest weekly & monthly) and Layer 3 facts for a user.
 * @param {string} phoneNumber
 * @returns {Promise<{ daily: Array<{ period_key: string, summary_text: string }>, weekly: Array<{ period_key: string, summary_text: string }>, monthly: Array<{ period_key: string, summary_text: string }>, facts: Array<{ fact_key: string, fact_value: string }> }>}
 */
export async function getMemoryContext(phoneNumber) {
  if (!phoneNumber) {
    return { daily: [], weekly: [], monthly: [], facts: [] };
  }

  const [dailyRes, weeklyRes, monthlyRes, factsRes] = await Promise.all([
    supabase
      .from('memory_summaries')
      .select('period_key, summary_text')
      .eq('phone_number', phoneNumber)
      .eq('period_type', 'daily')
      .order('period_key', { ascending: false })
      .limit(7),
    supabase
      .from('memory_summaries')
      .select('period_key, summary_text')
      .eq('phone_number', phoneNumber)
      .eq('period_type', 'weekly')
      .order('period_key', { ascending: false })
      .limit(3),
    supabase
      .from('memory_summaries')
      .select('period_key, summary_text')
      .eq('phone_number', phoneNumber)
      .eq('period_type', 'monthly')
      .order('period_key', { ascending: false })
      .limit(3),
    supabase
      .from('user_facts')
      .select('fact_key, fact_value')
      .eq('phone_number', phoneNumber)
      .order('updated_at', { ascending: false }),
  ]);

  if (dailyRes.error || weeklyRes.error || monthlyRes.error || factsRes.error) {
    const errMsg =
      dailyRes.error?.message ||
      weeklyRes.error?.message ||
      monthlyRes.error?.message ||
      factsRes.error?.message;
    throw new Error(`Gagal memuat konteks memori: ${errMsg}`);
  }

  return {
    daily: [...(dailyRes.data || [])].reverse(),
    weekly: [...(weeklyRes.data || [])].reverse(),
    monthly: [...(monthlyRes.data || [])].reverse(),
    facts: factsRes.data || [],
  };
}

/**
 * Runs hierarchical memory compaction (daily -> weekly -> monthly) for a single user.
 * @param {string} phoneNumber
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<void>}
 */
export async function ensureMemoryCompaction(phoneNumber, { force = false } = {}) {
  if (!phoneNumber || String(phoneNumber).startsWith('group_')) return;
  const todayWib = getWibDateStr();

  if (!force && lastCompactedDateByUser.get(phoneNumber) === todayWib) {
    return;
  }

  if (inFlightCompactions.has(phoneNumber)) {
    return inFlightCompactions.get(phoneNumber);
  }

  const run = (async () => {
    try {
      // 1. Summarize past days lacking a daily summary
      const { data: pastDatesRows, error: pastDatesErr } = await supabase
        .from('chat_messages')
        .select('date_str')
        .eq('phone_number', phoneNumber)
        .lt('date_str', todayWib)
        .order('date_str', { ascending: false })
        .limit(300);

      if (pastDatesErr) throw pastDatesErr;

      const uniquePastDates = [...new Set((pastDatesRows || []).map((r) => r.date_str))];
      if (uniquePastDates.length > 0) {
        const { data: existingDaily, error: existingDailyErr } = await supabase
          .from('memory_summaries')
          .select('period_key')
          .eq('phone_number', phoneNumber)
          .eq('period_type', 'daily')
          .in('period_key', uniquePastDates);

        if (existingDailyErr) throw existingDailyErr;

        const existingDailySet = new Set((existingDaily || []).map((r) => r.period_key));
        const missingDates = uniquePastDates
          .filter((d) => !existingDailySet.has(d))
          .sort()
          .slice(0, 5);

        for (const dateStr of missingDates) {
          const { data: dayMessages, error: dayErr } = await supabase
            .from('chat_messages')
            .select('role, content')
            .eq('phone_number', phoneNumber)
            .eq('date_str', dateStr)
            .order('created_at', { ascending: true })
            .order('id', { ascending: true });

          if (dayErr) throw dayErr;
          if (!dayMessages || dayMessages.length === 0) continue;

          const transcript = dayMessages
            .map((m) => `${m.role === 'user' ? 'User' : 'Asisten'}: ${m.content}`)
            .join('\n')
            .slice(0, 20000);

          const summaryText = await generateSummaryText(
            `Rangkum percakapan tanggal ${dateStr} berikut menjadi 3-5 poin padat Bahasa Indonesia (fokus pada keputusan, transaksi, file, fakta penting, dan tugas tertunda):\n\n${transcript}`
          );

          if (summaryText) {
            await supabase.from('memory_summaries').upsert(
              {
                phone_number: phoneNumber,
                period_type: 'daily',
                period_key: dateStr,
                summary_text: summaryText,
              },
              { onConflict: 'phone_number,period_type,period_key' }
            );
          }
        }
      }

      // 2. Condense completed weeks (daily -> weekly)
      const currentWeekKey = getIsoWeekKey(todayWib);
      const { data: allDailyRows, error: allDailyErr } = await supabase
        .from('memory_summaries')
        .select('period_key, summary_text')
        .eq('phone_number', phoneNumber)
        .eq('period_type', 'daily')
        .order('period_key', { ascending: true });

      if (allDailyErr) throw allDailyErr;

      const dailiesByWeek = new Map();
      for (const row of allDailyRows || []) {
        const wk = getIsoWeekKey(row.period_key);
        if (wk < currentWeekKey) {
          if (!dailiesByWeek.has(wk)) dailiesByWeek.set(wk, []);
          dailiesByWeek.get(wk).push(row);
        }
      }

      if (dailiesByWeek.size > 0) {
        const weekKeys = [...dailiesByWeek.keys()];
        const { data: existingWeekly, error: existingWeeklyErr } = await supabase
          .from('memory_summaries')
          .select('period_key')
          .eq('phone_number', phoneNumber)
          .eq('period_type', 'weekly')
          .in('period_key', weekKeys);

        if (existingWeeklyErr) throw existingWeeklyErr;
        const existingWeeklySet = new Set((existingWeekly || []).map((r) => r.period_key));

        for (const wk of weekKeys) {
          if (existingWeeklySet.has(wk)) continue;
          const items = dailiesByWeek.get(wk);
          const combined = items.map((i) => `[${i.period_key}]\n${i.summary_text}`).join('\n\n');
          const weeklySummary = await generateSummaryText(
            `Padatkan ringkasan harian minggu ${wk} berikut menjadi ringkasan mingguan (3-6 poin padat Bahasa Indonesia yang mempertahankan info penting & konteks jangka panjang):\n\n${combined}`
          );

          if (weeklySummary) {
            await supabase.from('memory_summaries').upsert(
              {
                phone_number: phoneNumber,
                period_type: 'weekly',
                period_key: wk,
                summary_text: weeklySummary,
              },
              { onConflict: 'phone_number,period_type,period_key' }
            );
          }
        }
      }

      // 3. Condense completed months (weekly -> monthly)
      const currentMonthKey = getMonthKey(todayWib);
      const { data: allWeeklyRows, error: allWeeklyErr } = await supabase
        .from('memory_summaries')
        .select('period_key, summary_text')
        .eq('phone_number', phoneNumber)
        .eq('period_type', 'weekly')
        .order('period_key', { ascending: true });

      if (allWeeklyErr) throw allWeeklyErr;

      const weekliesByMonth = new Map();
      for (const row of allWeeklyRows || []) {
        const mk = getMonthKeyFromIsoWeek(row.period_key);
        if (mk && mk < currentMonthKey) {
          if (!weekliesByMonth.has(mk)) weekliesByMonth.set(mk, []);
          weekliesByMonth.get(mk).push(row);
        }
      }

      if (weekliesByMonth.size > 0) {
        const monthKeys = [...weekliesByMonth.keys()];
        const { data: existingMonthly, error: existingMonthlyErr } = await supabase
          .from('memory_summaries')
          .select('period_key')
          .eq('phone_number', phoneNumber)
          .eq('period_type', 'monthly')
          .in('period_key', monthKeys);

        if (existingMonthlyErr) throw existingMonthlyErr;
        const existingMonthlySet = new Set((existingMonthly || []).map((r) => r.period_key));

        for (const mk of monthKeys) {
          if (existingMonthlySet.has(mk)) continue;
          const items = weekliesByMonth.get(mk);
          const combined = items.map((i) => `[${i.period_key}]\n${i.summary_text}`).join('\n\n');
          const monthlySummary = await generateSummaryText(
            `Padatkan ringkasan mingguan bulan ${mk} berikut menjadi ringkasan bulanan strategis (3-6 poin padat Bahasa Indonesia):\n\n${combined}`
          );

          if (monthlySummary) {
            await supabase.from('memory_summaries').upsert(
              {
                phone_number: phoneNumber,
                period_type: 'monthly',
                period_key: mk,
                summary_text: monthlySummary,
              },
              { onConflict: 'phone_number,period_type,period_key' }
            );
          }
        }
      }

      lastCompactedDateByUser.set(phoneNumber, todayWib);
    } catch (error) {
      console.error(`Gagal melakukan pemadatan memori untuk ${phoneNumber}:`, error.message);
    } finally {
      inFlightCompactions.delete(phoneNumber);
    }
  })();

  inFlightCompactions.set(phoneNumber, run);
  return run;
}

/**
 * Starts a periodic scheduler to compact hierarchical memories across active users.
 * @returns {NodeJS.Timeout}
 */
export function startMemoryScheduler() {
  const runAll = async () => {
    try {
      const { data: users } = await supabase
        .from('bot_users')
        .select('phone_number')
        .eq('is_active', true);

      for (const user of users || []) {
        await ensureMemoryCompaction(user.phone_number, { force: true });
      }
    } catch (error) {
      console.error('Error pada scheduler memori:', error.message);
    }
  };

  const timer = setInterval(runAll, COMPACTION_INTERVAL_MS);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  return timer;
}
