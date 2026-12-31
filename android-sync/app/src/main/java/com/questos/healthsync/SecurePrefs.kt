package com.questos.healthsync

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class SyncConfig(
    val owner: String = "",
    val repo: String = "",
    val branch: String = "main",
    val filePath: String = "data.json",
    val token: String = "",
    val pwaUrl: String = "",
    val autoSyncEnabled: Boolean = true,
    val intervalHours: Long = 3L,
    val lookbackDays: Int = 7
) {
    fun isReady(): Boolean =
        owner.isNotBlank() && repo.isNotBlank() && filePath.isNotBlank() && token.isNotBlank()
}

data class SyncStatus(
    val lastSyncTime: String = "",
    val lastResult: String = "Never synced",
    val lastSummary: String = "",
    val isError: Boolean = false
)

class SecurePrefs(context: Context) {

    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun loadConfig(): SyncConfig = SyncConfig(
        owner = prefs.getString(KEY_OWNER, "") ?: "",
        repo = prefs.getString(KEY_REPO, "") ?: "",
        branch = prefs.getString(KEY_BRANCH, "main")?.ifBlank { "main" } ?: "main",
        filePath = prefs.getString(KEY_PATH, "data.json")?.ifBlank { "data.json" } ?: "data.json",
        token = decryptToken(prefs.getString(KEY_TOKEN_ENC, null)),
        pwaUrl = prefs.getString(KEY_PWA_URL, "") ?: "",
        autoSyncEnabled = prefs.getBoolean(KEY_AUTO_SYNC, true),
        intervalHours = prefs.getLong(KEY_INTERVAL_HRS, 3L).coerceIn(1L, 24L),
        lookbackDays = prefs.getInt(KEY_LOOKBACK_DAYS, 7).coerceIn(1, 30)
    )

    fun saveConfig(config: SyncConfig) {
        prefs.edit()
            .putString(KEY_OWNER, config.owner.trim())
            .putString(KEY_REPO, config.repo.trim())
            .putString(KEY_BRANCH, config.branch.trim().ifBlank { "main" })
            .putString(KEY_PATH, config.filePath.trim().ifBlank { "data.json" })
            .putString(KEY_TOKEN_ENC, encryptToken(config.token.trim()))
            .putString(KEY_PWA_URL, config.pwaUrl.trim())
            .putBoolean(KEY_AUTO_SYNC, config.autoSyncEnabled)
            .putLong(KEY_INTERVAL_HRS, config.intervalHours)
            .putInt(KEY_LOOKBACK_DAYS, config.lookbackDays)
            .apply()
    }

    fun saveSchedule(enabled: Boolean, intervalHours: Long) {
        prefs.edit()
            .putBoolean(KEY_AUTO_SYNC, enabled)
            .putLong(KEY_INTERVAL_HRS, intervalHours.coerceIn(1L, 24L))
            .apply()
    }

    fun loadStatus(): SyncStatus = SyncStatus(
        lastSyncTime = prefs.getString(KEY_LAST_TIME, "") ?: "",
        lastResult = prefs.getString(KEY_LAST_RESULT, "Never synced") ?: "Never synced",
        lastSummary = prefs.getString(KEY_LAST_SUMMARY, "") ?: "",
        isError = prefs.getBoolean(KEY_LAST_ERROR, false)
    )

    fun saveStatus(status: SyncStatus) {
        prefs.edit()
            .putString(KEY_LAST_TIME, status.lastSyncTime)
            .putString(KEY_LAST_RESULT, status.lastResult)
            .putString(KEY_LAST_SUMMARY, status.lastSummary)
            .putBoolean(KEY_LAST_ERROR, status.isError)
            .apply()
    }

    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
        gen.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    private fun encryptToken(plain: String): String {
        if (plain.isEmpty()) return ""
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(iv.size + ciphertext.size)
        System.arraycopy(iv, 0, combined, 0, iv.size)
        System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)
        return Base64.encodeToString(combined, Base64.NO_WRAP)
    }

    private fun decryptToken(encoded: String?): String {
        if (encoded.isNullOrBlank()) return ""
        return try {
            val combined = Base64.decode(encoded, Base64.NO_WRAP)
            if (combined.size <= GCM_IV_LEN) return ""
            val iv = combined.copyOfRange(0, GCM_IV_LEN)
            val ciphertext = combined.copyOfRange(GCM_IV_LEN, combined.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            String(cipher.doFinal(ciphertext), Charsets.UTF_8)
        } catch (_: Exception) {
            ""
        }
    }

    companion object {
        private const val PREFS_NAME = "questos_health_sync_prefs"
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "questos_pat_aes_gcm_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_IV_LEN = 12

        private const val KEY_OWNER = "gh_owner"
        private const val KEY_REPO = "gh_repo"
        private const val KEY_BRANCH = "gh_branch"
        private const val KEY_PATH = "gh_path"
        private const val KEY_TOKEN_ENC = "gh_token_enc"
        private const val KEY_PWA_URL = "pwa_url"
        private const val KEY_AUTO_SYNC = "auto_sync"
        private const val KEY_INTERVAL_HRS = "interval_hrs"
        private const val KEY_LOOKBACK_DAYS = "lookback_days"
        private const val KEY_LAST_TIME = "last_sync_time"
        private const val KEY_LAST_RESULT = "last_sync_result"
        private const val KEY_LAST_SUMMARY = "last_sync_summary"
        private const val KEY_LAST_ERROR = "last_sync_error"
    }
}
