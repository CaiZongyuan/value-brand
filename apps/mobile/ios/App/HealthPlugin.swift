import Capacitor
import HealthKit

@objc(HealthPlugin)
final class HealthPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "HealthPlugin"
    let jsName = "VivianHealth"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestAccess", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "today", returnType: CAPPluginReturnPromise)
    ]
    private let steps = HKQuantityType(.stepCount)
    private let distance = HKQuantityType(.distanceWalkingRunning)
    private let sleep = HKCategoryType(.sleepAnalysis)
    @MainActor private lazy var store = HKHealthStore()
    @MainActor private var requestedBy: UUID?
    @MainActor private var requesting = false

    @objc func status(_ call: CAPPluginCall) {
        Task { @MainActor in
            let available = HKHealthStore.isHealthDataAvailable()
            let values = await self.summary()
            call.resolve(["available": available, "granted": !values.isEmpty])
        }
    }

    @objc func requestAccess(_ call: CAPPluginCall) {
        guard let generation = SessionStore.current?.generation, HKHealthStore.isHealthDataAvailable() else {
            return call.resolve(["granted": false])
        }
        Task { @MainActor in
            guard !self.requesting, SessionStore.current?.generation == generation else {
                return call.resolve(["granted": false])
            }
            self.requesting = true
            defer { self.requesting = false }
            do {
                try await self.store.requestAuthorization(toShare: [], read: [self.steps, self.distance, self.sleep])
                guard SessionStore.current?.generation == generation else { return call.resolve(["granted": false]) }
                self.requestedBy = generation
                // HealthKit hides read denials. Only an actual sample demonstrates readable data.
                let values = await self.summary()
                call.resolve(["granted": !values.isEmpty])
            } catch {
                self.requestedBy = nil
                call.resolve(["granted": false])
            }
        }
    }

    @objc func today(_ call: CAPPluginCall) {
        Task { @MainActor in
            let values = await self.summary()
            call.resolve(values)
        }
    }

    @MainActor private func summary() async -> [String: Double] {
        guard let generation = requestedBy, SessionStore.current?.generation == generation,
              HKHealthStore.isHealthDataAvailable() else { return [:] }
        let now = Date()
        let start = Calendar.current.startOfDay(for: now)
        let predicate = HKQuery.predicateForSamples(withStart: start, end: now, options: .strictStartDate)
        var values: [String: Double] = [:]
        values["steps"] = await sum(steps, unit: .count(), predicate: predicate)
        values["distanceMeters"] = await sum(distance, unit: .meter(), predicate: predicate)
        values["sleepMinutes"] = await sleepMinutes(from: start, to: now)
        return SessionStore.current?.generation == generation ? values : [:]
    }

    @MainActor private func sum(_ type: HKQuantityType, unit: HKUnit, predicate: NSPredicate) async -> Double? {
        let query = HKStatisticsQueryDescriptor(
            predicate: .quantitySample(type: type, predicate: predicate), options: .cumulativeSum
        )
        let statistics = try? await query.result(for: store)
        return statistics?.sumQuantity()?.doubleValue(for: unit)
    }

    @MainActor private func sleepMinutes(from start: Date, to end: Date) async -> Double? {
        let overlaps = HKQuery.predicateForSamples(withStart: start, end: end, options: [])
        let query = HKSampleQueryDescriptor(
            predicates: [.categorySample(type: sleep, predicate: overlaps)],
            sortDescriptors: [SortDescriptor(\.startDate)]
        )
        guard let samples = try? await query.result(for: store) else { return nil }
        // Clip overnight samples to today and merge overlapping devices and sleep stages.
        var countedThrough = start
        var seconds: TimeInterval = 0
        for sample in samples {
            guard let stage = HKCategoryValueSleepAnalysis(rawValue: sample.value),
                  HKCategoryValueSleepAnalysis.allAsleepValues.contains(stage) else { continue }
            let lower = max(countedThrough, sample.startDate)
            let upper = min(end, sample.endDate)
            if upper > lower {
                seconds += upper.timeIntervalSince(lower)
                countedThrough = upper
            }
        }
        return seconds > 0 ? (seconds / 60).rounded() : nil
    }
}
