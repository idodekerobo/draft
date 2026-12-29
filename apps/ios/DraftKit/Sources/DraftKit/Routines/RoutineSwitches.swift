import Observation

/// Routine switches whose save is still on its way. They lie over what the server last said, so a switch moves at once, a list that
/// loads meanwhile cannot move it back, and a failed save shows the server's answer again.
@MainActor @Observable
public final class RoutineSwitches {
    private var wanted: [String: Bool] = [:]
    public init() {}

    public func apply(to routine: Routine) -> Routine {
        guard let isOn = wanted[routine.id], isOn != routine.enabled else { return routine }
        var shown = routine
        shown.enabled = isOn
        shown.nextRunAt = nil
        return shown
    }

    /// Saves the newest position. A turn during a save waits for it, so the server gets them in order.
    public func turn(_ id: String, to isOn: Bool, save: (Bool) async throws -> Void) async throws {
        if wanted[id] != nil { wanted[id] = isOn; return }
        wanted[id] = isOn
        defer { wanted[id] = nil }
        while let now = wanted[id] {
            try await save(now)
            if wanted[id] == now { return }
        }
    }
}
