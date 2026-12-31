package com.questos.healthsync

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.ExerciseSessionRecord
import androidx.health.connect.client.records.RestingHeartRateRecord
import androidx.health.connect.client.records.SleepSessionRecord
import androidx.health.connect.client.records.StepsRecord
import androidx.health.connect.client.records.WeightRecord
import androidx.health.connect.client.request.AggregateRequest
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import java.time.Duration
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

class HealthDataReader(private val context: Context) {

    companion object {
        val READ_PERMISSIONS: Set<String> = setOf(
            HealthPermission.getReadPermission(SleepSessionRecord::class),
            HealthPermission.getReadPermission(WeightRecord::class),
            HealthPermission.getReadPermission(ExerciseSessionRecord::class),
            HealthPermission.getReadPermission(StepsRecord::class),
            HealthPermission.getReadPermission(RestingHeartRateRecord::class)
        )

        val ALL_PERMISSIONS: Set<String> = READ_PERMISSIONS +
            HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND

        private val DATE_FMT = DateTimeFormatter.ofPattern("yyyy-MM-dd")
        private val TIME_FMT = DateTimeFormatter.ofPattern("HH:mm")
    }

    fun getAvailabilityStatus(): Int = HealthConnectClient.getSdkStatus(context)

    fun createClient(): HealthConnectClient = HealthConnectClient.getOrCreate(context)

    suspend fun getGrantedPermissions(): Set<String> {
        return createClient().permissionController.getGrantedPermissions()
    }

    suspend fun readRecentSnapshots(lookbackDays: Int = 7): List<DailyHealthSnapshot> {
        val client = createClient()
        val granted = client.permissionController.getGrantedPermissions()
        val zone = ZoneId.systemDefault()
        val today = LocalDate.now(zone)
        val startDate = today.minusDays((lookbackDays - 1).coerceAtLeast(0).toLong())
        val windowStart = startDate.minusDays(1).atStartOfDay(zone).toInstant()
        val windowEnd = today.plusDays(1).atStartOfDay(zone).toInstant()

        // 1. Sleep sessions (grouped by local wake date)
        val sleepByDate = mutableMapOf<String, Triple<String, String, Double>>()
        if (HealthPermission.getReadPermission(SleepSessionRecord::class) in granted) {
            try {
                val res = client.readRecords(
                    ReadRecordsRequest(
                        recordType = SleepSessionRecord::class,
                        timeRangeFilter = TimeRangeFilter.between(windowStart, windowEnd)
                    )
                )
                // Group sessions by wake date, picking the longest main sleep session per wake day
                val grouped = res.records.groupBy { rec ->
                    val endZdt = rec.endTime.atZone(rec.endZoneOffset ?: zone)
                    endZdt.toLocalDate().format(DATE_FMT)
                }
                for ((dateKey, sessions) in grouped) {
                    val main = sessions.maxByOrNull { Duration.between(it.startTime, it.endTime).toMinutes() }
                        ?: continue
                    val mins = Duration.between(main.startTime, main.endTime).toMinutes()
                    if (mins < 60) continue // Ignore sub-hour micro-naps
                    val startZdt = main.startTime.atZone(main.startZoneOffset ?: zone)
                    val endZdt = main.endTime.atZone(main.endZoneOffset ?: zone)
                    sleepByDate[dateKey] = Triple(
                        startZdt.format(TIME_FMT),
                        endZdt.format(TIME_FMT),
                        mins / 60.0
                    )
                }
            } catch (_: Exception) {
                // Skip if unavailable or denied
            }
        }

        // 2. Weight (latest per local date)
        val weightByDate = mutableMapOf<String, Double>()
        if (HealthPermission.getReadPermission(WeightRecord::class) in granted) {
            try {
                val res = client.readRecords(
                    ReadRecordsRequest(
                        recordType = WeightRecord::class,
                        timeRangeFilter = TimeRangeFilter.between(windowStart, windowEnd)
                    )
                )
                val grouped = res.records.groupBy { rec ->
                    rec.time.atZone(rec.zoneOffset ?: zone).toLocalDate().format(DATE_FMT)
                }
                for ((dateKey, recs) in grouped) {
                    val latest = recs.maxByOrNull { it.time } ?: continue
                    val kg = latest.weight.inKilograms
                    if (kg in 25.0..300.0) {
                        weightByDate[dateKey] = kg
                    }
                }
            } catch (_: Exception) {
            }
        }

        // 3. Exercise sessions (summed per local start date)
        val workoutMinsByDate = mutableMapOf<String, Int>()
        val workoutTypesByDate = mutableMapOf<String, LinkedHashSet<String>>()
        if (HealthPermission.getReadPermission(ExerciseSessionRecord::class) in granted) {
            try {
                val res = client.readRecords(
                    ReadRecordsRequest(
                        recordType = ExerciseSessionRecord::class,
                        timeRangeFilter = TimeRangeFilter.between(windowStart, windowEnd)
                    )
                )
                for (rec in res.records) {
                    val dateKey = rec.startTime.atZone(rec.startZoneOffset ?: zone)
                        .toLocalDate().format(DATE_FMT)
                    val mins = Duration.between(rec.startTime, rec.endTime).toMinutes().toInt()
                    if (mins <= 0) continue
                    workoutMinsByDate[dateKey] = (workoutMinsByDate[dateKey] ?: 0) + mins
                    val label = mapExerciseType(rec.exerciseType, rec.title)
                    workoutTypesByDate.getOrPut(dateKey) { linkedSetOf() }.add(label)
                }
            } catch (_: Exception) {
            }
        }

        // 4. Resting heart rate (latest per local date)
        val rhrByDate = mutableMapOf<String, Long>()
        if (HealthPermission.getReadPermission(RestingHeartRateRecord::class) in granted) {
            try {
                val res = client.readRecords(
                    ReadRecordsRequest(
                        recordType = RestingHeartRateRecord::class,
                        timeRangeFilter = TimeRangeFilter.between(windowStart, windowEnd)
                    )
                )
                val grouped = res.records.groupBy { rec ->
                    rec.time.atZone(rec.zoneOffset ?: zone).toLocalDate().format(DATE_FMT)
                }
                for ((dateKey, recs) in grouped) {
                    val latest = recs.maxByOrNull { it.time } ?: continue
                    if (latest.beatsPerMinute in 30..180) {
                        rhrByDate[dateKey] = latest.beatsPerMinute
                    }
                }
            } catch (_: Exception) {
            }
        }

        // 5. Deduplicated daily steps via Health Connect aggregate API
        val stepsByDate = mutableMapOf<String, Long>()
        if (HealthPermission.getReadPermission(StepsRecord::class) in granted) {
            var d = startDate
            while (!d.isAfter(today)) {
                val dayStart = d.atStartOfDay(zone).toInstant()
                val dayEnd = d.plusDays(1).atStartOfDay(zone).toInstant()
                try {
                    val agg = client.aggregate(
                        AggregateRequest(
                            metrics = setOf(StepsRecord.COUNT_TOTAL),
                            timeRangeFilter = TimeRangeFilter.between(dayStart, dayEnd)
                        )
                    )
                    val total = agg[StepsRecord.COUNT_TOTAL]
                    if (total != null && total > 0L) {
                        stepsByDate[d.format(DATE_FMT)] = total
                    }
                } catch (_: Exception) {
                }
                d = d.plusDays(1)
            }
        }

        // Assemble daily snapshots for [startDate..today]
        val snapshots = mutableListOf<DailyHealthSnapshot>()
        var d = startDate
        while (!d.isAfter(today)) {
            val key = d.format(DATE_FMT)
            val sleep = sleepByDate[key]
            val types = workoutTypesByDate[key]?.take(2)?.joinToString(" + ")
            snapshots.add(
                DailyHealthSnapshot(
                    date = key,
                    sleepBedtime = sleep?.first,
                    sleepWakeTime = sleep?.second,
                    sleepHours = sleep?.third,
                    weightKg = weightByDate[key],
                    steps = stepsByDate[key],
                    restingHr = rhrByDate[key],
                    workoutMins = workoutMinsByDate[key],
                    workoutTypes = types
                )
            )
            d = d.plusDays(1)
        }
        return snapshots
    }

    private fun mapExerciseType(type: Int, customTitle: String?): String {
        if (!customTitle.isNullOrBlank() && customTitle.length <= 24) return customTitle.trim()
        return when (type) {
            ExerciseSessionRecord.EXERCISE_TYPE_YOGA -> "Yoga"
            ExerciseSessionRecord.EXERCISE_TYPE_STRENGTH_TRAINING,
            ExerciseSessionRecord.EXERCISE_TYPE_WEIGHTLIFTING -> "Strength"
            ExerciseSessionRecord.EXERCISE_TYPE_CALISTHENICS -> "Resistance"
            ExerciseSessionRecord.EXERCISE_TYPE_HIGH_INTENSITY_INTERVAL_TRAINING -> "HIIT"
            ExerciseSessionRecord.EXERCISE_TYPE_WALKING -> "Walk"
            ExerciseSessionRecord.EXERCISE_TYPE_RUNNING,
            ExerciseSessionRecord.EXERCISE_TYPE_RUNNING_TREADMILL -> "Run"
            ExerciseSessionRecord.EXERCISE_TYPE_BIKING,
            ExerciseSessionRecord.EXERCISE_TYPE_BIKING_STATIONARY -> "Cycle"
            ExerciseSessionRecord.EXERCISE_TYPE_SWIMMING_POOL,
            ExerciseSessionRecord.EXERCISE_TYPE_SWIMMING_OPEN_WATER -> "Swim"
            ExerciseSessionRecord.EXERCISE_TYPE_STRETCHING,
            ExerciseSessionRecord.EXERCISE_TYPE_PILATES -> "Mobility"
            ExerciseSessionRecord.EXERCISE_TYPE_BADMINTON,
            ExerciseSessionRecord.EXERCISE_TYPE_TENNIS -> "Racket"
            else -> "Workout"
        }
    }
}
