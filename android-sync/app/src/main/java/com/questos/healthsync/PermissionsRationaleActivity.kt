package com.questos.healthsync

import android.os.Bundle
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat

/**
 * Mandatory Health Connect privacy rationale activity (Android 13 and Android 14+ VIEW_PERMISSION_USAGE).
 */
class PermissionsRationaleActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val pad = (20 * resources.displayMetrics.density).toInt()
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad * 2, pad, pad)
            setBackgroundColor(ContextCompat.getColor(this@PermissionsRationaleActivity, R.color.paper_bg))
        }

        val title = TextView(this).apply {
            text = "QuestOS Health Sync — Privacy & Data Use"
            textSize = 20f
            setTextColor(ContextCompat.getColor(this@PermissionsRationaleActivity, R.color.ink_primary))
            setPadding(0, 0, 0, pad / 2)
        }

        val body = TextView(this).apply {
            text = """
                QuestOS Health Sync is a personal, open-source companion app that reads only the health metrics you approve from Android Health Connect:

                • Sleep Sessions — bedtime, wake time, and sleep duration (to auto-check your bedtime goal).
                • Weight — daily weight in kg.
                • Exercise Sessions — workout duration and activity type.
                • Steps — daily step totals.
                • Resting Heart Rate — daily resting bpm.
                • Background Read — allows automatic periodic syncing via Android WorkManager.

                Zero third-party servers:
                Your health data is sent directly from this phone to the private GitHub repository you configure (api.github.com). Your GitHub token is encrypted on-device using Android Keystore. No analytics, ads, or external servers are used.
            """.trimIndent()
            textSize = 14f
            setLineSpacing(4f, 1.15f)
            setTextColor(ContextCompat.getColor(this@PermissionsRationaleActivity, R.color.ink_muted))
        }

        container.addView(title)
        container.addView(body)
        setContentView(ScrollView(this).apply { addView(container) })
    }
}
