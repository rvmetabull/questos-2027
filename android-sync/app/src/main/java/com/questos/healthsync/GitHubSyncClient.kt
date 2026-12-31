package com.questos.healthsync

import android.util.Base64
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.time.LocalDate
import java.time.format.DateTimeFormatter

sealed class GitHubSyncOutcome {
    data class Success(val summary: String, val updatedDays: Int) : GitHubSyncOutcome()
    data class Error(val message: String) : GitHubSyncOutcome()
}

class GitHubSyncClient {

    fun syncSnapshots(
        config: SyncConfig,
        snapshots: List<DailyHealthSnapshot>,
        nowIso: String = Instant.now().toString()
    ): GitHubSyncOutcome {
        if (!config.isReady()) {
            return GitHubSyncOutcome.Error("GitHub owner, repo, path, and PAT are required.")
        }

        // Retry once automatically on HTTP 409 Conflict (concurrent PWA edit)
        for (attempt in 1..2) {
            val remote = fetchRemoteFile(config)
                ?: return GitHubSyncOutcome.Error("Could not reach GitHub API.")

            if (remote.error != null) {
                return GitHubSyncOutcome.Error(remote.error)
            }

            val merged = HealthJsonMerger.merge(
                existingJson = remote.content,
                snapshots = snapshots,
                nowIso = nowIso
            )

            if (!merged.changed) {
                return GitHubSyncOutcome.Success(merged.summary, 0)
            }

            val todayStr = LocalDate.now().format(DateTimeFormatter.ISO_LOCAL_DATE)
            val putResult = putRemoteFile(
                config = config,
                newContent = merged.mergedJson,
                sha = remote.sha,
                commitMessage = "sync(health): Health Connect update ($todayStr)"
            )

            when {
                putResult.ok -> return GitHubSyncOutcome.Success(merged.summary, merged.updatedDays)
                putResult.statusCode == 409 && attempt == 1 -> continue // Re-fetch & re-merge
                else -> return GitHubSyncOutcome.Error(putResult.error ?: "GitHub PUT failed (${putResult.statusCode})")
            }
        }
        return GitHubSyncOutcome.Error("Sync conflict persisted after retry.")
    }

    private data class RemoteFile(val content: String, val sha: String?, val error: String? = null)
    private data class PutResult(val ok: Boolean, val statusCode: Int, val error: String? = null)

    private fun buildEndpoint(config: SyncConfig, includeRef: Boolean): String {
        val cleanPath = config.filePath.trim().trimStart('/')
        val base = "https://api.github.com/repos/${config.owner.trim()}/${config.repo.trim()}/contents/$cleanPath"
        return if (includeRef) "$base?ref=${config.branch.trim()}" else base
    }

    private fun fetchRemoteFile(config: SyncConfig): RemoteFile? {
        val conn = (URL(buildEndpoint(config, includeRef = true)).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 15_000
            readTimeout = 20_000
            setRequestProperty("Authorization", "Bearer ${config.token}")
            setRequestProperty("Accept", "application/vnd.github+json")
            setRequestProperty("X-GitHub-Api-Version", "2022-11-28")
            setRequestProperty("User-Agent", "QuestOS-HealthSync-Android/1.0")
        }
        return try {
            val code = conn.responseCode
            val body = readBody(conn)
            when (code) {
                200 -> {
                    val obj = JSONObject(body)
                    val sha = obj.optString("sha", "")
                    val b64 = obj.optString("content", "").replace("\n", "").replace("\r", "")
                    val decoded = String(Base64.decode(b64, Base64.DEFAULT), Charsets.UTF_8)
                    RemoteFile(content = decoded, sha = sha)
                }
                401, 403 -> RemoteFile("", null, "GitHub auth failed (HTTP $code). Check fine-grained PAT scope.")
                404 -> RemoteFile("", null, "File not found (HTTP 404). Verify owner/repo/path.")
                else -> RemoteFile("", null, "GitHub GET failed (HTTP $code).")
            }
        } catch (e: Exception) {
            RemoteFile("", null, "Network error: ${e.message ?: "unknown"}")
        } finally {
            conn.disconnect()
        }
    }

    private fun putRemoteFile(
        config: SyncConfig,
        newContent: String,
        sha: String?,
        commitMessage: String
    ): PutResult {
        val payload = JSONObject().apply {
            put("message", commitMessage)
            put("content", Base64.encodeToString(newContent.toByteArray(Charsets.UTF_8), Base64.NO_WRAP))
            put("branch", config.branch.trim())
            if (!sha.isNullOrBlank()) put("sha", sha)
        }
        val conn = (URL(buildEndpoint(config, includeRef = false)).openConnection() as HttpURLConnection).apply {
            requestMethod = "PUT"
            doOutput = true
            connectTimeout = 15_000
            readTimeout = 25_000
            setRequestProperty("Authorization", "Bearer ${config.token}")
            setRequestProperty("Accept", "application/vnd.github+json")
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            setRequestProperty("X-GitHub-Api-Version", "2022-11-28")
            setRequestProperty("User-Agent", "QuestOS-HealthSync-Android/1.0")
        }
        return try {
            conn.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val body = readBody(conn)
            if (code in 200..299) {
                PutResult(ok = true, statusCode = code)
            } else {
                val msg = try {
                    JSONObject(body).optString("message", "HTTP $code")
                } catch (_: Exception) {
                    "HTTP $code"
                }
                PutResult(ok = false, statusCode = code, error = "GitHub write failed: $msg")
            }
        } catch (e: Exception) {
            PutResult(ok = false, statusCode = 0, error = "Network error: ${e.message ?: "unknown"}")
        } finally {
            conn.disconnect()
        }
    }

    private fun readBody(conn: HttpURLConnection): String {
        val stream = if (conn.responseCode in 200..299) conn.inputStream else conn.errorStream
        if (stream == null) return ""
        return BufferedReader(InputStreamReader(stream, Charsets.UTF_8)).use { it.readText() }
    }
}
