import Foundation
import Testing
@testable import DraftKit

@MainActor
struct RoutineSwitchesTests {
    let routine = try! DraftJSON.decoder.decode(Routine.self, from: Data(#"""
        {"id":"a","taskType":"agent","title":"A","routineDescription":"","editable":"full","needsReconnect":false,"visibility":"workspace","scheduleDescription":"Daily","enabled":true,"preset":"daily","time":"09:00","timezone":"UTC","kind":"recurring","nextRunAt":"2026-12-28T09:00:00Z"}
        """#.utf8))

    @Test func itMovesAtOnceAndStaysUntilTheSaveEnds() async throws {
        let switches = RoutineSwitches()
        #expect(switches.apply(to: routine) == routine)
        try await switches.turn("a", to: false) { isOn in
            #expect(!isOn)
            // A list that loads now still has the old answer.
            #expect(!switches.apply(to: routine).enabled)
            #expect(switches.apply(to: routine).nextRunAt == nil)
        }
        #expect(switches.apply(to: routine) == routine)
    }

    @Test func aFailedSaveMovesItBack() async {
        let switches = RoutineSwitches()
        await #expect(throws: APIError.offline) { try await switches.turn("a", to: false) { _ in throw APIError.offline } }
        #expect(switches.apply(to: routine).enabled)
    }

    @Test func aTurnDuringASaveIsSavedAfterIt() async throws {
        let switches = RoutineSwitches()
        var saved: [Bool] = []
        try await switches.turn("a", to: false) { isOn in
            saved.append(isOn)
            if saved.count == 1 { try await switches.turn("a", to: true) { _ in Issue.record("two saves at once") } }
        }
        #expect(saved == [false, true])
    }
}
