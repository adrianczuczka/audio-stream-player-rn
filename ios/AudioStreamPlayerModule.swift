import AVFoundation
import ExpoModulesCore

/// Expo module entry point for Apple platforms: manages per-id
/// `PcmStreamPlayer`s, coordinates the shared `AVAudioSession` on iOS, and
/// handles system interruptions and delayed idle engine/session teardown.
public final class AudioStreamPlayerModule: Module {
  private var players = [Int: PcmStreamPlayer]()
  // Pending idle check that stops idle engines and deactivates the session.
  // Delayed so back-to-back utterances don't let other apps' audio resume
  // for a moment between them.
  private var idleWork: DispatchWorkItem?
  private static let idleDelay: TimeInterval = 1.0

  #if os(iOS)
    // How the most recent `create` asked for the shared session to be
    // managed: "playback", "voiceChat" or "manual".
    private var sessionConfig = "playback"
    private var managesSession: Bool { sessionConfig != "manual" }
    private var sessionActive = false
    private var interruptionObserver: NSObjectProtocol?
  #endif

  public func definition() -> ModuleDefinition {
    Name("AudioStreamPlayer")

    Events("onPlayerEvent")

    OnCreate {
      #if os(iOS)
        DispatchQueue.main.async { [weak self] in
          guard let self = self, self.interruptionObserver == nil else { return }
          self.interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
          ) { [weak self] note in
            self?.handleInterruption(note)
          }
        }
      #endif
    }

    OnDestroy {
      let cleanup = {
        self.idleWork?.cancel()
        self.idleWork = nil
        #if os(iOS)
          if let observer = self.interruptionObserver {
            NotificationCenter.default.removeObserver(observer)
            self.interruptionObserver = nil
          }
        #endif
        for player in self.players.values {
          player.release()
        }
        self.players.removeAll()
        #if os(iOS)
          if self.sessionActive && self.sessionConfig == "playback" {
            self.sessionActive = false
            try? AVAudioSession.sharedInstance().setActive(
              false,
              options: .notifyOthersOnDeactivation
            )
          }
        #endif
      }
      if Thread.isMainThread {
        cleanup()
      } else {
        DispatchQueue.main.async(execute: cleanup)
      }
    }

    AsyncFunction("create") {
      (playerId: Int, sampleRate: Int, channels: Int, format: String, audioSession: String) throws in
      try self.createPlayer(
        playerId: playerId,
        sampleRate: sampleRate,
        channels: channels,
        format: format,
        audioSession: audioSession
      )
    }.runOnQueue(.main)

    AsyncFunction("feed") { (playerId: Int, data: Data) throws in
      let player = try self.requirePlayer(playerId)
      do {
        try player.feed(data)
      } catch {
        throw self.wrapError(error)
      }
    }.runOnQueue(.main)

    AsyncFunction("play") { (playerId: Int) throws in
      let player = try self.requirePlayer(playerId)
      self.idleWork?.cancel()
      self.idleWork = nil
      do {
        #if os(iOS)
          try self.activateSessionIfManaged()
        #endif
        try player.play()
      } catch {
        self.scheduleIdleCheck()
        throw self.wrapError(error)
      }
    }.runOnQueue(.main)

    AsyncFunction("pause") { (playerId: Int) throws in
      try self.requirePlayer(playerId).pause()
    }.runOnQueue(.main)

    AsyncFunction("stop") { (playerId: Int) throws in
      try self.requirePlayer(playerId).stop()
    }.runOnQueue(.main)

    AsyncFunction("endOfStream") { (playerId: Int) throws in
      try self.requirePlayer(playerId).endOfStream()
    }.runOnQueue(.main)

    AsyncFunction("setVolume") { (playerId: Int, volume: Double) throws in
      try self.requirePlayer(playerId).setVolume(volume)
    }.runOnQueue(.main)

    AsyncFunction("bufferedDurationMicros") { (playerId: Int) throws -> Double in
      Double(try self.requirePlayer(playerId).bufferedDurationMicros())
    }.runOnQueue(.main)

    AsyncFunction("dispose") { (playerId: Int) in
      if let player = self.players.removeValue(forKey: playerId) {
        player.release()
      }
      self.scheduleIdleCheck()
    }.runOnQueue(.main)
  }

  private func createPlayer(
    playerId: Int,
    sampleRate: Int,
    channels: Int,
    format: String,
    audioSession: String
  ) throws {
    let isFloat = format == "f32le"

    if playerId == 0 {
      for stale in players.values {
        stale.release()
      }
      players.removeAll()
      scheduleIdleCheck()
    } else if let stale = players.removeValue(forKey: playerId) {
      stale.release()
    }

    #if os(iOS)
      sessionConfig = audioSession
      let session = AVAudioSession.sharedInstance()
      do {
        switch sessionConfig {
        case "voiceChat":
          // The iOS 26 SDK (Swift 6.2) renamed .allowBluetooth; both
          // names map to the same option on every iOS version.
          #if compiler(>=6.2)
            let bluetooth = AVAudioSession.CategoryOptions.allowBluetoothHFP
          #else
            let bluetooth = AVAudioSession.CategoryOptions.allowBluetooth
          #endif
          try session.setCategory(
            .playAndRecord,
            mode: .voiceChat,
            options: [.defaultToSpeaker, bluetooth]
          )
        case "manual":
          break
        default:
          try session.setCategory(.playback, mode: .spokenAudio)
        }
      } catch {
        throw wrapError(error)
      }
    #endif

    do {
      let player = try PcmStreamPlayer(
        sampleRate: sampleRate,
        channels: channels,
        isFloat: isFloat
      ) { [weak self] event in
        guard let self = self else { return }
        var payload: [String: Any?] = ["playerId": playerId]
        for (key, value) in event {
          payload[key] = value
        }
        self.sendEvent("onPlayerEvent", payload)
        if event["event"] as? String == "state" {
          self.scheduleIdleCheck()
        }
      }
      players[playerId] = player
    } catch {
      throw wrapError(error)
    }
  }

  private func requirePlayer(_ playerId: Int) throws -> PcmStreamPlayer {
    guard let player = players[playerId] else {
      throw Exception(
        name: "PlayerNotFoundException",
        description: "No player with id \(playerId)",
        code: "not_found"
      )
    }
    return player
  }

  private func wrapError(_ error: Error) -> Exception {
    if let existing = error as? Exception {
      return existing
    }
    return Exception(
      name: "AudioStreamPlayerException",
      description: error.localizedDescription,
      code: "audio_stream_player"
    )
  }

  /// Once every player is idle, stops their engines and, in `playback`
  /// mode, deactivates the session so other apps' audio resumes.
  private func scheduleIdleCheck() {
    idleWork?.cancel()
    idleWork = nil
    guard players.values.allSatisfy({ $0.isIdle }) else { return }
    let work = DispatchWorkItem { [weak self] in
      self?.handleIdle()
    }
    idleWork = work
    DispatchQueue.main.asyncAfter(
      deadline: .now() + Self.idleDelay,
      execute: work
    )
  }

  private func handleIdle() {
    idleWork = nil
    guard players.values.allSatisfy({ $0.isIdle }) else { return }
    // Map before checking so every idle engine stops, not just the ones
    // before the first that keeps running.
    let enginesStopped = players.values
      .map { $0.stopEngineIfIdle() }
      .allSatisfy { $0 }
    #if os(iOS)
      // Deactivating stops every running audio object in the app, not
      // just ours. In voiceChat mode a recorder is expected to outlive
      // each utterance, so the session stays active until the app
      // deactivates it. A player with audio fed ahead of play() keeps
      // its engine running, and deactivating would stop it and could
      // drop that audio, so the session stays active until it drains
      // or stops.
      guard sessionActive && sessionConfig == "playback" && enginesStopped else {
        return
      }
      sessionActive = false
      // The session is inactive even when this throws isBusy, so the
      // error carries nothing to undo.
      try? AVAudioSession.sharedInstance().setActive(
        false,
        options: .notifyOthersOnDeactivation
      )
    #else
      _ = enginesStopped
    #endif
  }

  #if os(iOS)
    private func activateSessionIfManaged() throws {
      guard managesSession else { return }
      try AVAudioSession.sharedInstance().setActive(true)
      sessionActive = true
    }

    /// A phone call, Siri or another app's non-mixable audio took the
    /// session. The system has already stopped every engine, so playing
    /// players move to paused instead of reporting `playing` in silence.
    ///
    /// When the interruption ends with `.shouldResume`, the players it
    /// paused resume by themselves. Apple recommends this, and the app
    /// has no other way to learn when the interruption ended. Without
    /// `.shouldResume`, or when the app manages the session itself, they
    /// stay paused until the app calls `play()`.
    private func handleInterruption(_ note: Notification) {
      guard
        let info = note.userInfo,
        let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
        let type = AVAudioSession.InterruptionType(rawValue: rawType)
      else { return }
      switch type {
      case .began:
        sessionActive = false
        for player in players.values {
          player.interruptionBegan()
        }
      case .ended:
        let rawOptions =
          info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        let shouldResume = AVAudioSession.InterruptionOptions(
          rawValue: rawOptions
        ).contains(.shouldResume)
        let interrupted = players.values.filter { $0.pausedByInterruption }
        guard shouldResume && managesSession && !interrupted.isEmpty else {
          for player in interrupted {
            player.clearInterruption()
          }
          return
        }
        do {
          idleWork?.cancel()
          idleWork = nil
          try activateSessionIfManaged()
        } catch {
          for player in interrupted {
            player.clearInterruption()
            player.emitError(
              "Could not reactivate the audio session: \(error.localizedDescription)"
            )
          }
          return
        }
        for player in interrupted {
          player.resumeAfterInterruption()
        }
      @unknown default:
        break
      }
    }
  #endif
}
