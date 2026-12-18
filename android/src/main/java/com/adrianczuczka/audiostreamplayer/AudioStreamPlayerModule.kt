package com.adrianczuczka.audiostreamplayer

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ConcurrentHashMap

/**
 * Expo module entry point for Android: manages per-id [PcmStreamPlayer]s and
 * coordinates transient [AudioManager] audio focus across players.
 */
class AudioStreamPlayerModule : Module() {
  private class PlayerEntry(
    val player: PcmStreamPlayer,
    // False for audioSession == "manual": the app manages audio focus itself.
    val managesFocus: Boolean,
  )

  private val players = ConcurrentHashMap<Int, PlayerEntry>()
  private val focusLock = Any()
  private val mainHandler = Handler(Looper.getMainLooper())

  // Guarded by [focusLock].
  private var focusHeld = false
  private var focusRequest: AudioFocusRequest? = null

  private val abandonFocusIfIdle = Runnable {
    synchronized(focusLock) {
      if (managedPlayers().all { it.player.isIdle }) {
        abandonFocusLocked()
      }
    }
  }

  private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
    if (Looper.myLooper() == Looper.getMainLooper()) {
      onFocusChange(change)
    } else {
      mainHandler.post { onFocusChange(change) }
    }
  }

  private fun audioManager(): AudioManager? =
    appContext.reactContext?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

  override fun definition() = ModuleDefinition {
    Name("AudioStreamPlayer")

    Events("onPlayerEvent")

    AsyncFunction("create") {
        playerId: Int,
        sampleRate: Int,
        channels: Int,
        format: String,
        audioSession: String ->
      createPlayer(playerId, sampleRate, channels, format, audioSession)
    }

    AsyncFunction("feed") { playerId: Int, data: ByteArray ->
      requirePlayer(playerId).player.feed(data)
    }

    AsyncFunction("play") { playerId: Int ->
      val entry = requirePlayer(playerId)
      if (entry.managesFocus && !requestFocus()) {
        throw CodedException(
          "audio_focus_denied",
          "The system denied audio focus, for example during a phone call",
          null,
        )
      }
      try {
        entry.player.play()
      } catch (e: Exception) {
        scheduleIdleCheck()
        throw CodedException("audio_stream_player", e.message, e)
      }
    }

    AsyncFunction("pause") { playerId: Int ->
      requirePlayer(playerId).player.pause()
    }

    AsyncFunction("stop") { playerId: Int ->
      requirePlayer(playerId).player.stop()
    }

    AsyncFunction("endOfStream") { playerId: Int ->
      requirePlayer(playerId).player.endOfStream()
    }

    AsyncFunction("setVolume") { playerId: Int, volume: Double ->
      requirePlayer(playerId).player.setVolume(volume)
    }

    AsyncFunction("bufferedDurationMicros") { playerId: Int ->
      requirePlayer(playerId).player.bufferedDurationMicros().toDouble()
    }

    AsyncFunction("dispose") { playerId: Int ->
      players.remove(playerId)?.player?.release()
      scheduleIdleCheck()
    }

    OnDestroy {
      releaseAll()
      mainHandler.removeCallbacks(abandonFocusIfIdle)
      synchronized(focusLock) {
        abandonFocusLocked()
      }
    }
  }

  private fun createPlayer(
    playerId: Int,
    sampleRate: Int,
    channels: Int,
    format: String,
    audioSession: String,
  ) {
    val isFloat = format == "f32le"
    val managesFocus = audioSession != "manual"

    // Player ids start at 0 in each JS runtime; if the module survived a
    // reload without OnDestroy, id 0 means a fresh JS runtime: release all
    // stale players so their AudioTracks and writer threads never leak.
    if (playerId == 0) {
      releaseAll()
    } else {
      players.remove(playerId)?.player?.release()
    }

    val player = try {
      PcmStreamPlayer(sampleRate, channels, isFloat) { event ->
        dispatch(playerId, event)
      }
    } catch (e: Exception) {
      throw CodedException("audio_stream_player", e.message, e)
    }

    players[playerId] = PlayerEntry(player, managesFocus)
  }

  private fun requirePlayer(playerId: Int): PlayerEntry =
    players[playerId]
      ?: throw CodedException("not_found", "No player with id $playerId", null)

  private fun dispatch(playerId: Int, event: Map<String, Any>) {
    val payload = HashMap<String, Any?>(event.size + 1)
    payload["playerId"] = playerId
    payload.putAll(event)
    try {
      sendEvent("onPlayerEvent", payload)
    } catch (_: Exception) {
      // Module may already be tearing down while the writer thread finishes.
    }
    if (event["event"] == "state") {
      scheduleIdleCheck()
    }
  }

  private fun releaseAll() {
    val snapshot = players.values.toList()
    players.clear()
    for (entry in snapshot) {
      entry.player.release()
    }
    scheduleIdleCheck()
  }

  private fun managedPlayers(): List<PlayerEntry> =
    players.values.filter { it.managesFocus }

  private fun scheduleIdleCheck() {
    mainHandler.removeCallbacks(abandonFocusIfIdle)
    val shouldSchedule = synchronized(focusLock) {
      focusHeld && managedPlayers().all { it.player.isIdle }
    }
    if (shouldSchedule) {
      mainHandler.postDelayed(abandonFocusIfIdle, IDLE_DELAY_MS)
    }
  }

  private fun requestFocus(): Boolean {
    val manager = audioManager() ?: return true
    synchronized(focusLock) {
      mainHandler.removeCallbacks(abandonFocusIfIdle)
      if (focusHeld) return true
      val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val request = focusRequest ?: AudioFocusRequest.Builder(
          AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
        )
          .setAudioAttributes(
            AudioAttributes.Builder()
              .setUsage(AudioAttributes.USAGE_MEDIA)
              .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
              .build()
          )
          // Ducked speech is hard to follow: pause instead.
          .setWillPauseWhenDucked(true)
          .setOnAudioFocusChangeListener(focusListener, mainHandler)
          .build()
          .also { focusRequest = it }
        manager.requestAudioFocus(request)
      } else {
        @Suppress("DEPRECATION")
        manager.requestAudioFocus(
          focusListener,
          AudioManager.STREAM_MUSIC,
          AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK,
        )
      }
      focusHeld = granted == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
      return focusHeld
    }
  }

  private fun abandonFocusLocked() {
    if (!focusHeld) return
    focusHeld = false
    val manager = audioManager() ?: return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      focusRequest?.let { manager.abandonAudioFocusRequest(it) }
    } else {
      @Suppress("DEPRECATION")
      manager.abandonAudioFocus(focusListener)
    }
  }

  /**
   * A transient loss (a phone call, navigation prompt or notification)
   * pauses playing players, and they resume when focus returns, as Android
   * recommends. A permanent loss (another app started playback) pauses
   * them for good; the app resumes with play(), which requests focus again.
   */
  private fun onFocusChange(change: Int) {
    val held = synchronized(focusLock) { focusHeld }
    if (!held) return
    when (change) {
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
        for (entry in managedPlayers()) {
          entry.player.pauseForFocusLoss(resumable = true)
        }
      }
      AudioManager.AUDIOFOCUS_GAIN -> {
        for (entry in managedPlayers()) {
          entry.player.resumeAfterFocusGain()
        }
      }
      AudioManager.AUDIOFOCUS_LOSS -> {
        for (entry in managedPlayers()) {
          entry.player.pauseForFocusLoss(resumable = false)
        }
        synchronized(focusLock) {
          abandonFocusLocked()
        }
      }
    }
  }

  private companion object {
    const val IDLE_DELAY_MS = 1000L
  }
}
