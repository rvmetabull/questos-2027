package com.questos.healthsync

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit

class HealthSyncWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val prefs = SecurePrefs(applicationContext)
        val config = prefs.loadConfig()
        val timeStamp = LocalDateTime.now().format(DateTimeFormatter.ofPattern("MMM d, HH:mm"))

        if (!config.isReady()) {
            prefs.saveStatus(
                SyncStatus(
                    lastSyncTime = timeStamp,
                    lastResult = "Setup incomplete",
                    lastSummary = "Enter GitHub owner, repo, and PAT first.",
                    isError = true
                )
            )
            return@withContext Result.failure()
        }

        val reader = HealthDataReader(applicationContext)
        if (reader.getAvailabilityStatus() != HealthConnectClient.SDK_AVAILABLE) {
            prefs.saveStatus(
                SyncStatus(
                    lastSyncTime = timeStamp,
                    lastResult = "Health Connect unavailable",
                    lastSummary = "Install or enable Health Connect on this device.",
                    isError = true
                )
            )
            return@withContext Result.failure()
        }

        return@withContext try {
            val granted = reader.getGrantedPermissions()
            val anyReadGranted = HealthDataReader.READ_PERMISSIONS.any { it in granted }
            if (!anyReadGranted) {
                prefs.saveStatus(
                    SyncStatus(
                        lastSyncTime = timeStamp,
                        lastResult = "Missing Health Connect permissions",
                        lastSummary = "Open app and tap Grant Health Connect Permissions.",
                        isError = true
                    )
                )
                return@withContext Result.failure()
            }

            val snapshots = reader.readRecentSnapshots(config.lookbackDays)
            val outcome = GitHubSyncClient().syncSnapshots(config, snapshots)

            when (outcome) {
                is GitHubSyncOutcome.Success -> {
                    prefs.saveStatus(
                        SyncStatus(
                            lastSyncTime = timeStamp,
                            lastResult = if (outcome.updatedDays > 0) "Synced OK" else "Up to date",
                            lastSummary = outcome.summary,
                            isError = false
                        )
                    )
                    Result.success()
                }
                is GitHubSyncOutcome.Error -> {
                    prefs.saveStatus(
                        SyncStatus(
                            lastSyncTime = timeStamp,
                            lastResult = "Sync error",
                            lastSummary = outcome.message,
                            isError = true
                        )
                    )
                    if (runAttemptCount < 2) Result.retry() else Result.failure()
                }
            }
        } catch (e: Exception) {
            prefs.saveStatus(
                SyncStatus(
                    lastSyncTime = timeStamp,
                    lastResult = "Sync error",
                    lastSummary = e.message ?: "Unexpected failure",
                    isError = true
                )
            )
            if (runAttemptCount < 2) Result.retry() else Result.failure()
        }
    }

    companion object {
        const val PERIODIC_WORK_NAME = "questos_health_periodic_sync"
        const val ONE_TIME_WORK_NAME = "questos_health_manual_sync"

        fun schedulePeriodic(context: Context, enabled: Boolean, intervalHours: Long) {
            val wm = WorkManager.getInstance(context)
            if (!enabled) {
                wm.cancelUniqueWork(PERIODIC_WORK_NAME)
                return
            }
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val request = PeriodicWorkRequestBuilder<HealthSyncWorker>(
                intervalHours.coerceIn(1L, 24L),
                TimeUnit.HOURS
            )
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.MINUTES)
                .build()

            wm.enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME,
                ExistingPeriodicWorkPolicy.UPDATE,
                request
            )
        }

        fun enqueueNow(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val request = OneTimeWorkRequestBuilder<HealthSyncWorker>()
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                ONE_TIME_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request
            )
        }
    }
}
