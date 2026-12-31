package com.questos.healthsync

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HealthJsonMergerTest {

    @Test
    fun bedtimeCutoffEvaluatesEveningAndAfterMidnightCorrectly() {
        assertEquals(true, HealthJsonMerger.isBedtimeOnTime("22:30", "22:45"))
        assertEquals(true, HealthJsonMerger.isBedtimeOnTime("22:45", "22:45"))
        assertEquals(false, HealthJsonMerger.isBedtimeOnTime("22:46", "22:45"))
        assertEquals(false, HealthJsonMerger.isBedtimeOnTime("23:20", "22:45"))
        assertEquals(false, HealthJsonMerger.isBedtimeOnTime("00:15", "22:45"))
        assertEquals(false, HealthJsonMerger.isBedtimeOnTime("01:30", "22:45"))
        // Midday nap should return null
        assertNull(HealthJsonMerger.isBedtimeOnTime("14:15", "22:45"))
    }

    @Test
    fun mergePreservesManualFieldsAndAutoChecksFirstDominoAndWorkout() {
        val existing = """
            {
              "version": 1,
              "updatedAt": "2027-01-04T08:00:00Z",
              "profile": { "bedtimeCutoff": "22:45" },
              "dailyLogs": {
                "2027-01-04": {
                  "adventure": "Ship architecture RFC",
                  "bedOnTime": null,
                  "audioChores": true,
                  "sunlight": true,
                  "meditation": true,
                  "workout": "None",
                  "deepThink": true,
                  "sonTime": false,
                  "guitar": true,
                  "weightKg": null,
                  "ytMins": 30,
                  "sleepExcuse": ""
                }
              }
            }
        """.trimIndent()

        val snap = DailyHealthSnapshot(
            date = "2027-01-04",
            sleepBedtime = "22:32",
            sleepWakeTime = "06:04",
            sleepHours = 7.53,
            weightKg = 84.84,
            steps = 8420L,
            restingHr = 61L,
            workoutMins = 35,
            workoutTypes = "Yoga"
        )

        val res = HealthJsonMerger.merge(existing, listOf(snap), "2027-01-04T09:00:00Z")
        assertTrue(res.changed)
        assertEquals(1, res.updatedDays)

        val root = JSONObject(res.mergedJson)
        val day = root.getJSONObject("dailyLogs").getJSONObject("2027-01-04")

        // Preserved manual fields
        assertEquals("Ship architecture RFC", day.getString("adventure"))
        assertTrue(day.getBoolean("audioChores"))
        assertTrue(day.getBoolean("deepThink"))
        assertEquals(30, day.getInt("ytMins"))

        // Synced fields
        assertEquals("22:32", day.getString("sleepBedtime"))
        assertEquals("06:04", day.getString("sleepWakeTime"))
        assertEquals(7.5, day.getDouble("sleepHours"), 0.01)
        assertTrue(day.getBoolean("bedOnTime"))
        assertEquals(84.8, day.getDouble("weightKg"), 0.01)
        assertEquals(8420L, day.getLong("steps"))
        assertEquals(61L, day.getLong("restingHr"))
        assertEquals(35, day.getInt("workoutMins"))
        assertEquals("Yoga", day.getString("workoutTypes"))
        assertEquals("Yoga", day.getString("workout"))

        // Second identical merge must be idempotent (no noisy GitHub commit!)
        val res2 = HealthJsonMerger.merge(res.mergedJson, listOf(snap), "2027-01-04T12:00:00Z")
        assertFalse(res2.changed)
        assertEquals(0, res2.updatedDays)
    }

    @Test
    fun mergeMarksLateBedtimeFalseAndPreservesManualWorkoutString() {
        val existing = """
            {
              "version": 1,
              "profile": { "bedtimeCutoff": "22:45" },
              "dailyLogs": {
                "2027-01-05": {
                  "adventure": "",
                  "bedOnTime": false,
                  "workout": "Bands"
                }
              }
            }
        """.trimIndent()

        val snap = DailyHealthSnapshot(
            date = "2027-01-05",
            sleepBedtime = "23:18",
            sleepWakeTime = "06:30",
            sleepHours = 7.2,
            workoutMins = 10,
            workoutTypes = "Walk"
        )

        val res = HealthJsonMerger.merge(existing, listOf(snap), "2027-01-05T07:00:00Z")
        val day = JSONObject(res.mergedJson).getJSONObject("dailyLogs").getJSONObject("2027-01-05")
        assertFalse(day.getBoolean("bedOnTime"))
        // Manual workout "Bands" stays preserved
        assertEquals("Bands", day.getString("workout"))
    }
}
