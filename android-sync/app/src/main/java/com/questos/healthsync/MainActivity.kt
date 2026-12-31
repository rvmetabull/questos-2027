package com.questos.healthsync

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.health.connect.client.permission.HealthPermission
import androidx.lifecycle.lifecycleScope
import com.google.android.material.button.MaterialButton
import com.google.android.material.chip.ChipGroup
import com.google.android.material.materialswitch.MaterialSwitch
import com.google.android.material.textfield.TextInputEditText
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

class MainActivity : AppCompatActivity() {

    private lateinit var prefs: SecurePrefs
    private lateinit var reader: HealthDataReader

    private lateinit var tvStatusBadge: TextView
    private lateinit var tvPermissionsDetail: TextView
    private lateinit var tvLastSync: TextView
    private lateinit var tvLastSummary: TextView

    private lateinit var etOwner: TextInputEditText
    private lateinit var etRepo: TextInputEditText
    private lateinit var etFilePath: TextInputEditText
    private lateinit var etBranch: TextInputEditText
    private lateinit var etToken: TextInputEditText
    private lateinit var etPwaUrl: TextInputEditText

    private lateinit var swAutoSync: MaterialSwitch
    private lateinit var cgInterval: ChipGroup
    private lateinit var btnGrantPermissions: MaterialButton
    private lateinit var btnBatterySettings: MaterialButton
    private lateinit var btnSaveConfig: MaterialButton
    private lateinit var btnSyncNow: MaterialButton
    private lateinit var btnOpenPwa: MaterialButton

    private val requestPermissionsLauncher = registerForActivityResult(
        PermissionController.createRequestPermissionResultContract()
    ) { granted ->
        refreshHealthConnectStatus()
        val count = HealthDataReader.ALL_PERMISSIONS.count { it in granted }
        Toast.makeText(this, "Granted $count / ${HealthDataReader.ALL_PERMISSIONS.size} permissions", Toast.LENGTH_SHORT).show()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        prefs = SecurePrefs(this)
        reader = HealthDataReader(this)

        bindViews()
        populateConfig()
        wireActions()
        refreshHealthConnectStatus()
        renderSyncStatus()
    }

    override fun onResume() {
        super.onResume()
        refreshHealthConnectStatus()
        renderSyncStatus()
    }

    private fun bindViews() {
        tvStatusBadge = findViewById(R.id.tvStatusBadge)
        tvPermissionsDetail = findViewById(R.id.tvPermissionsDetail)
        tvLastSync = findViewById(R.id.tvLastSync)
        tvLastSummary = findViewById(R.id.tvLastSummary)

        etOwner = findViewById(R.id.etOwner)
        etRepo = findViewById(R.id.etRepo)
        etFilePath = findViewById(R.id.etFilePath)
        etBranch = findViewById(R.id.etBranch)
        etToken = findViewById(R.id.etToken)
        etPwaUrl = findViewById(R.id.etPwaUrl)

        swAutoSync = findViewById(R.id.swAutoSync)
        cgInterval = findViewById(R.id.cgInterval)
        btnGrantPermissions = findViewById(R.id.btnGrantPermissions)
        btnBatterySettings = findViewById(R.id.btnBatterySettings)
        btnSaveConfig = findViewById(R.id.btnSaveConfig)
        btnSyncNow = findViewById(R.id.btnSyncNow)
        btnOpenPwa = findViewById(R.id.btnOpenPwa)
    }

    private fun populateConfig() {
        val cfg = prefs.loadConfig()
        etOwner.setText(cfg.owner)
        etRepo.setText(cfg.repo)
        etFilePath.setText(cfg.filePath)
        etBranch.setText(cfg.branch)
        etToken.setText(cfg.token)
        etPwaUrl.setText(cfg.pwaUrl)
        swAutoSync.isChecked = cfg.autoSyncEnabled
        val chipId = when (cfg.intervalHours) {
            1L -> R.id.chip1h
            6L -> R.id.chip6h
            12L -> R.id.chip12h
            else -> R.id.chip3h
        }
        cgInterval.check(chipId)
    }

    private fun selectedIntervalHours(): Long = when (cgInterval.checkedChipId) {
        R.id.chip1h -> 1L
        R.id.chip6h -> 6L
        R.id.chip12h -> 12L
        else -> 3L
    }

    private fun readConfigFromInputs(): SyncConfig = SyncConfig(
        owner = etOwner.text?.toString().orEmpty().trim(),
        repo = etRepo.text?.toString().orEmpty().trim(),
        branch = etBranch.text?.toString().orEmpty().trim().ifBlank { "main" },
        filePath = etFilePath.text?.toString().orEmpty().trim().ifBlank { "data.json" },
        token = etToken.text?.toString().orEmpty().trim(),
        pwaUrl = etPwaUrl.text?.toString().orEmpty().trim(),
        autoSyncEnabled = swAutoSync.isChecked,
        intervalHours = selectedIntervalHours(),
        lookbackDays = 7
    )

    private fun wireActions() {
        btnGrantPermissions.setOnClickListener {
            val status = reader.getAvailabilityStatus()
            if (status == HealthConnectClient.SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED) {
                val uri = Uri.parse("market://details?id=com.google.android.apps.healthdata")
                startActivity(Intent(Intent.ACTION_VIEW, uri))
                return@setOnClickListener
            }
            if (status != HealthConnectClient.SDK_AVAILABLE) {
                Toast.makeText(this, "Health Connect is not available on this device.", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            requestPermissionsLauncher.launch(HealthDataReader.ALL_PERMISSIONS)
        }

        btnBatterySettings.setOnClickListener {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.fromParts("package", packageName, null)
            }
            startActivity(intent)
            Toast.makeText(this, "Tap App battery usage → Unrestricted", Toast.LENGTH_LONG).show()
        }

        btnSaveConfig.setOnClickListener {
            val cfg = readConfigFromInputs()
            prefs.saveConfig(cfg)
            HealthSyncWorker.schedulePeriodic(this, cfg.autoSyncEnabled, cfg.intervalHours)
            Toast.makeText(this, "Saved & schedule updated", Toast.LENGTH_SHORT).show()
        }

        swAutoSync.setOnCheckedChangeListener { _, isChecked ->
            val hrs = selectedIntervalHours()
            prefs.saveSchedule(isChecked, hrs)
            HealthSyncWorker.schedulePeriodic(this, isChecked, hrs)
        }

        cgInterval.setOnCheckedStateChangeListener { _, _ ->
            val hrs = selectedIntervalHours()
            val enabled = swAutoSync.isChecked
            prefs.saveSchedule(enabled, hrs)
            HealthSyncWorker.schedulePeriodic(this, enabled, hrs)
        }

        btnSyncNow.setOnClickListener {
            val cfg = readConfigFromInputs()
            prefs.saveConfig(cfg)
            HealthSyncWorker.schedulePeriodic(this, cfg.autoSyncEnabled, cfg.intervalHours)
            if (!cfg.isReady()) {
                Toast.makeText(this, "Fill in GitHub owner, repo, and PAT first.", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            runForegroundSync(cfg)
        }

        btnOpenPwa.setOnClickListener {
            val url = etPwaUrl.text?.toString().orEmpty().trim()
            if (url.startsWith("https://") || url.startsWith("http://")) {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            } else {
                Toast.makeText(this, "Enter your QuestOS PWA URL above (https://...)", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun refreshHealthConnectStatus() {
        val status = reader.getAvailabilityStatus()
        when (status) {
            HealthConnectClient.SDK_AVAILABLE -> {
                lifecycleScope.launch {
                    try {
                        val granted = reader.getGrantedPermissions()
                        val readGranted = HealthDataReader.READ_PERMISSIONS.count { it in granted }
                        val bgGranted = HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND in granted
                        tvStatusBadge.text = if (readGranted == HealthDataReader.READ_PERMISSIONS.size && bgGranted) {
                            "Health Connect Ready (Background Sync Enabled)"
                        } else if (readGranted > 0) {
                            "Health Connect Partially Connected"
                        } else {
                            "Health Connect Available — Tap Grant Below"
                        }
                        val colorRes = if (readGranted > 0 && bgGranted) R.color.ok_green else R.color.warn_amber
                        tvStatusBadge.setTextColor(ContextCompat.getColor(this@MainActivity, colorRes))
                        val bgLabel = if (bgGranted) "Background: ON" else "Background: OFF (tap Grant)"
                        tvPermissionsDetail.text = "Metrics granted: $readGranted/${HealthDataReader.READ_PERMISSIONS.size} · $bgLabel"
                    } catch (e: Exception) {
                        tvStatusBadge.text = "Health Connect Error"
                        tvStatusBadge.setTextColor(ContextCompat.getColor(this@MainActivity, R.color.err_red))
                        tvPermissionsDetail.text = e.message ?: "Unable to read permission state"
                    }
                }
            }
            HealthConnectClient.SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED -> {
                tvStatusBadge.text = "Health Connect Update Required"
                tvStatusBadge.setTextColor(ContextCompat.getColor(this, R.color.warn_amber))
                tvPermissionsDetail.text = "Tap Grant below to install/update Health Connect from Google Play."
            }
            else -> {
                tvStatusBadge.text = "Health Connect Not Supported on This Device"
                tvStatusBadge.setTextColor(ContextCompat.getColor(this, R.color.err_red))
                tvPermissionsDetail.text = "Requires Android 9+ with Health Connect."
            }
        }
    }

    private fun renderSyncStatus() {
        val st = prefs.loadStatus()
        tvLastSync.text = if (st.lastSyncTime.isNotBlank()) {
            "Last sync: ${st.lastSyncTime} — ${st.lastResult}"
        } else {
            "Last sync: ${st.lastResult}"
        }
        val colorRes = when {
            st.isError -> R.color.err_red
            st.lastSyncTime.isNotBlank() -> R.color.ok_green
            else -> R.color.ink_primary
        }
        tvLastSync.setTextColor(ContextCompat.getColor(this, colorRes))
        if (st.lastSummary.isNotBlank()) {
            tvLastSummary.visibility = View.VISIBLE
            tvLastSummary.text = st.lastSummary
        } else {
            tvLastSummary.visibility = View.GONE
        }
    }

    private fun runForegroundSync(cfg: SyncConfig) {
        btnSyncNow.isEnabled = false
        btnSyncNow.text = "Syncing..."
        lifecycleScope.launch {
            val timeStamp = LocalDateTime.now().format(DateTimeFormatter.ofPattern("MMM d, HH:mm"))
            try {
                val snapshots = withContext(Dispatchers.IO) {
                    reader.readRecentSnapshots(cfg.lookbackDays)
                }
                val outcome = withContext(Dispatchers.IO) {
                    GitHubSyncClient().syncSnapshots(cfg, snapshots)
                }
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
                        Toast.makeText(this@MainActivity, outcome.summary, Toast.LENGTH_LONG).show()
                    }
                    is GitHubSyncOutcome.Error -> {
                        prefs.saveStatus(
                            SyncStatus(
                                lastSyncTime = timeStamp,
                                lastResult = "Sync failed",
                                lastSummary = outcome.message,
                                isError = true
                            )
                        )
                        Toast.makeText(this@MainActivity, outcome.message, Toast.LENGTH_LONG).show()
                    }
                }
            } catch (e: Exception) {
                prefs.saveStatus(
                    SyncStatus(
                        lastSyncTime = timeStamp,
                        lastResult = "Sync failed",
                        lastSummary = e.message ?: "Unexpected error",
                        isError = true
                    )
                )
                Toast.makeText(this@MainActivity, "Sync error: ${e.message}", Toast.LENGTH_LONG).show()
            } finally {
                btnSyncNow.isEnabled = true
                btnSyncNow.text = "Sync Health Connect Now"
                renderSyncStatus()
            }
        }
    }
}
