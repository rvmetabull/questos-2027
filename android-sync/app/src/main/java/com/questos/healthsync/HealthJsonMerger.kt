package com.questos.healthsync

import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.round

/**
 * Aggregated daily health snapshot extracted from Health Connect for a single local date (YYYY-MM-DD).
 */
data class DailyHealthSnapshot(
    val date: String,
    val sleepBedtime: String? = null,   // "HH:mm" (24h local time)
    val sleepWakeTime: String? = null,  // "HH:mm" (24h local time)
    val sleepHours: Double? = null,
    val weightKg: Double? = null,
    val steps: Long? = null,
    val restingHr: Long? = null,
    val workoutMins: Int? = null,
    val workoutTypes: String? = null
) {
    fun hasAnyData(): Boolean =
        sleepBedtime != null || sleepHours != null || weightKg != null ||
            steps != null || restingHr != null || (workoutMins != null && workoutMins > 0)
}

data class MergeResult(
    val mergedJson: String,
    val changed: Boolean,
    val updatedDays: Int,
    val summary: String
)

/**
 * Pure, JVM-testable non-destructive merger between Health Connect snapshots and QuestOS data.json.
 * Never deletes or overwrites manual QuestOS fields (adventure, audioChores, sunlight, meditation,
 * deepThink, sonTime, guitar, ytMins, sleepExcuse).
 */
object HealthJsonMerger {

    /**
     * Evaluates whether a bedtime (HH:mm) meets the cutoff (HH:mm, e.g. "22:45").
     * Sleep starting between 18:00 and cutoff (inclusive) counts as on-time.
     * Sleep starting after cutoff (e.g. 22:50) or after midnight (00:00..05:59) counts as late (false).
     * Daytime naps (06:00..17:59) return null (do not alter First Domino).
     */
    fun isBedtimeOnTime(bedtimeHHmm: String, cutoffHHmm: String = "22:45"): Boolean? {
        val bedMin = parseHHmm(bedtimeHHmm) ?: return null
        val cutMin = parseHHmm(cutoffHHmm) ?: (22 * 60 + 45)

        // Ignore midday naps (06:00..17:59)
        if (bedMin in (6 * 60) until (18 * 60)) return null

        // Shift timeline so 18:00 = 0, midnight = 360, 05:59 = 719
        fun shift(m: Int): Int = if (m >= 18 * 60) m - 18 * 60 else m + 6 * 60
        return shift(bedMin) <= shift(cutMin)
    }

    private fun parseHHmm(value: String): Int? {
        val parts = value.trim().split(":")
        if (parts.size < 2) return null
        val h = parts[0].toIntOrNull() ?: return null
        val m = parts[1].toIntOrNull() ?: return null
        if (h !in 0..23 || m !in 0..59) return null
        return h * 60 + m
    }

    fun round1(value: Double): Double = round(value * 10.0) / 10.0

    fun merge(
        existingJson: String,
        snapshots: List<DailyHealthSnapshot>,
        nowIso: String
    ): MergeResult {
        val root = JSONObject(existingJson)
        val profile = root.optJSONObject("profile") ?: JSONObject().also { root.put("profile", it) }
        val cutoff = profile.optString("bedtimeCutoff", "22:45").ifBlank { "22:45" }
        val dailyLogs = root.optJSONObject("dailyLogs") ?: JSONObject().also { root.put("dailyLogs", it) }

        var anyChanged = false
        var updatedDays = 0
        val sorted = snapshots.filter { it.hasAnyData() }.sortedBy { it.date }

        for (snap in sorted) {
            val hadEntry = dailyLogs.has(snap.date)
            val log = dailyLogs.optJSONObject(snap.date) ?: createDefaultDailyLog()
            var dayChanged = false

            // 1. Sleep metrics & First Domino auto-check
            if (snap.sleepBedtime != null) {
                val prevBed = log.optString("sleepBedtime", "")
                if (prevBed != snap.sleepBedtime) {
                    log.put("sleepBedtime", snap.sleepBedtime)
                    dayChanged = true

                    val onTime = isBedtimeOnTime(snap.sleepBedtime, cutoff)
                    if (onTime != null) {
                        val currentBedOnTime = if (log.isNull("bedOnTime")) null else log.optBoolean("bedOnTime")
                        if (currentBedOnTime == null || prevBed.isNotEmpty() || currentBedOnTime != onTime) {
                            log.put("bedOnTime", onTime)
                            dayChanged = true
                        }
                    }
                } else if (log.isNull("bedOnTime")) {
                    val onTime = isBedtimeOnTime(snap.sleepBedtime, cutoff)
                    if (onTime != null) {
                        log.put("bedOnTime", onTime)
                        dayChanged = true
                    }
                }
            }

            if (snap.sleepWakeTime != null && log.optString("sleepWakeTime", "") != snap.sleepWakeTime) {
                log.put("sleepWakeTime", snap.sleepWakeTime)
                dayChanged = true
            }

            if (snap.sleepHours != null) {
                val rounded = round1(snap.sleepHours)
                val prev = if (log.isNull("sleepHours")) null else log.optDouble("sleepHours")
                if (prev == null || abs(prev - rounded) >= 0.05) {
                    log.put("sleepHours", rounded)
                    dayChanged = true
                }
            }

            // 2. Weight (kg)
            if (snap.weightKg != null) {
                val rounded = round1(snap.weightKg)
                val prev = if (log.isNull("weightKg")) null else log.optDouble("weightKg")
                if (prev == null || abs(prev - rounded) >= 0.05) {
                    log.put("weightKg", rounded)
                    dayChanged = true
                }
            }

            // 3. Steps
            if (snap.steps != null && snap.steps > 0) {
                val prev = if (log.isNull("steps")) -1L else log.optLong("steps", -1L)
                if (prev != snap.steps) {
                    log.put("steps", snap.steps)
                    dayChanged = true
                }
            }

            // 4. Resting Heart Rate
            if (snap.restingHr != null && snap.restingHr > 0) {
                val prev = if (log.isNull("restingHr")) -1L else log.optLong("restingHr", -1L)
                if (prev != snap.restingHr) {
                    log.put("restingHr", snap.restingHr)
                    dayChanged = true
                }
            }

            // 5. Workouts (QuestOS uses string workout e.g. "None", "Yoga", "Bands", "Walk")
            if (snap.workoutMins != null && snap.workoutMins > 0) {
                val prevMins = if (log.isNull("workoutMins")) 0 else log.optInt("workoutMins", 0)
                if (prevMins != snap.workoutMins) {
                    log.put("workoutMins", snap.workoutMins)
                    dayChanged = true
                }
                val typeLabel = snap.workoutTypes?.takeIf { it.isNotBlank() } ?: "Workout"
                if (log.optString("workoutTypes", "") != typeLabel) {
                    log.put("workoutTypes", typeLabel)
                    dayChanged = true
                }
                val currentWorkout = log.optString("workout", "None").ifBlank { "None" }
                if (snap.workoutMins >= 15 && (currentWorkout == "None" || currentWorkout == "Rest")) {
                    log.put("workout", typeLabel)
                    dayChanged = true
                }
            }

            if (dayChanged) {
                log.put("healthSyncedAt", nowIso)
                log.put("updatedAt", nowIso)
                dailyLogs.put(snap.date, log)
                anyChanged = true
                updatedDays++
            } else if (!hadEntry) {
                // Nothing changed and wasn't present
            }
        }

        if (anyChanged) {
            root.put("updatedAt", nowIso)
            root.put("lastHealthSyncAt", nowIso)
        }

        val latest = sorted.lastOrNull()
        val summary = buildSummary(latest, updatedDays)
        return MergeResult(
            mergedJson = root.toString(2),
            changed = anyChanged,
            updatedDays = updatedDays,
            summary = summary
        )
    }

    private fun buildSummary(latest: DailyHealthSnapshot?, updatedDays: Int): String {
        if (latest == null) return "No Health Connect records found in the last 7 days."
        val parts = mutableListOf<String>()
        latest.sleepHours?.let { hrs ->
            val bed = latest.sleepBedtime?.let { " (bed $it)" } ?: ""
            parts.add("${round1(hrs)}h sleep$bed")
        }
        latest.weightKg?.let { parts.add("${round1(it)} kg") }
        latest.steps?.let { if (it > 0) parts.add("%,d steps".format(it)) }
        latest.restingHr?.let { if (it > 0) parts.add("$it bpm RHR") }
        latest.workoutMins?.let { if (it > 0) parts.add("${latest.workoutTypes ?: "Workout"} ${it}m") }
        val prefix = if (updatedDays > 0) "Updated $updatedDays day(s)" else "Already up to date"
        return if (parts.isEmpty()) prefix else "$prefix · ${latest.date}: ${parts.joinToString(" · ")}"
    }

    private fun createDefaultDailyLog(): JSONObject = JSONObject().apply {
        put("adventure", "")
        put("bedOnTime", false)
        put("audioChores", false)
        put("sunlight", false)
        put("meditation", false)
        put("workout", "None")
        put("deepThink", false)
        put("sonTime", false)
        put("guitar", false)
        put("weightKg", JSONObject.NULL)
        put("ytMins", 0)
        put("sleepExcuse", "")
    }
}
