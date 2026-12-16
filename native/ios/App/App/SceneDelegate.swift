import UIKit
import Capacitor
import WidgetKit
import Speech
import AVFoundation
import EventKit
import EventKitUI
import CoreLocation

// Tar emot det som widgeten ska visa från webbappen (WidgetData.set i app.js) och sparar det
// i den delade App Group-lagringen, där widgeten läser det.
@objc(WidgetDataPlugin)
public class WidgetDataPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "WidgetDataPlugin"
    public let jsName = "WidgetData"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "set", returnType: CAPPluginReturnPromise)
    ]

    @objc func set(_ call: CAPPluginCall) {
        let json = call.getString("json") ?? ""
        UserDefaults(suiteName: "group.se.bildagboken.app")?.set(json, forKey: "widget")
        WidgetCenter.shared.reloadAllTimelines()
        call.resolve()
    }
}

// Lägg till i kalendern: iPhones egen ruta för en ny händelse, ifylld från webbappen (CalendarEvent.add).
// Från iOS 17 behövs ingen tillgång till kalendern för rutan, eftersom iOS sparar händelsen själv.
// Webbvyn i appen kan inte öppna en kalenderfil (.ics), så därför behövs det här.
@objc(CalendarEventPlugin)
public class CalendarEventPlugin: CAPPlugin, CAPBridgedPlugin, EKEventEditViewDelegate {
    public let identifier = "CalendarEventPlugin"
    public let jsName = "CalendarEvent"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "add", returnType: CAPPluginReturnPromise)
    ]
    private let store = EKEventStore()
    private var pending: CAPPluginCall?

    @objc func add(_ call: CAPPluginCall) {
        let show = { DispatchQueue.main.async { self.present(call) } }
        if #available(iOS 17.0, *) { show(); return }
        store.requestAccess(to: .event) { ok, _ in
            if ok { show() } else { DispatchQueue.main.async { call.reject("Kalendern är inte tillåten.", "denied") } }
        }
    }

    private func present(_ call: CAPPluginCall) {
        let ev = EKEvent(eventStore: store)
        ev.title = call.getString("title") ?? "Bildagboken"
        let start = Date(timeIntervalSince1970: (call.getDouble("start") ?? Date().timeIntervalSince1970 * 1000) / 1000)
        ev.startDate = start
        ev.endDate = Date(timeIntervalSince1970: (call.getDouble("end") ?? start.timeIntervalSince1970 * 1000 + 3600000) / 1000)
        ev.isAllDay = call.getBool("allDay") ?? false
        ev.notes = call.getString("notes")
        if let loc = call.getString("location"), !loc.isEmpty {
            ev.location = loc
            if let lat = call.getDouble("lat"), let lon = call.getDouble("lon") {
                let sl = EKStructuredLocation(title: call.getString("placeTitle") ?? loc)
                sl.geoLocation = CLLocation(latitude: lat, longitude: lon)
                sl.radius = 100
                ev.structuredLocation = sl
            }
        }
        if let off = call.getDouble("alarm") { ev.addAlarm(EKAlarm(relativeOffset: off)) }
        ev.calendar = store.defaultCalendarForNewEvents
        let vc = EKEventEditViewController()
        vc.eventStore = store
        vc.event = ev
        vc.editViewDelegate = self
        pending = call
        guard let top = bridge?.viewController else { call.reject("Ingen vy.", "failed"); return }
        top.present(vc, animated: true)
    }

    public func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) {
        controller.dismiss(animated: true)
        pending?.resolve(["saved": action == .saved])
        pending = nil
    }
}

// Diktering till Glenn i Fråga om bilen: Apples taligenkänning, eftersom webbvyn i appen saknar den.
// Webbappen anropar SpeechInput.start({ lang }) och får texten löpande i händelsen "partial" ({ text, final }).
// SpeechInput.stop() avslutar, och det sista resultatet kommer då som final.
@objc(SpeechInputPlugin)
public class SpeechInputPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SpeechInputPlugin"
    public let jsName = "SpeechInput"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "available", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
    ]
    // En ny ljudmotor för varje gång man pratar. Efter att Glenn har läst upp ett svar har ljudet bytt läge
    // (uppspelning), och en gammal motor kan då fortsätta med fel ljudformat utan att något når taligenkänningen.
    private var engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?

    @objc func available(_ call: CAPPluginCall) {
        let r = SFSpeechRecognizer(locale: Locale(identifier: call.getString("lang") ?? "sv-SE"))
        call.resolve(["available": r?.isAvailable ?? false])
    }

    @objc func start(_ call: CAPPluginCall) {
        let lang = call.getString("lang") ?? "sv-SE"
        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else {
                DispatchQueue.main.async { call.reject("Taligenkänning är inte tillåten.", "denied") }
                return
            }
            AVAudioSession.sharedInstance().requestRecordPermission { granted in
                DispatchQueue.main.async {
                    guard granted else { call.reject("Mikrofonen är inte tillåten.", "denied"); return }
                    do {
                        try self.begin(lang)
                        call.resolve()
                    } catch {
                        self.finish()
                        call.reject("Mikrofonen gick inte att starta.", "failed")
                    }
                }
            }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.stopEngine()
            self.request?.endAudio()
            call.resolve()
        }
    }

    private func begin(_ lang: String) throws {
        finish()
        guard let rec = SFSpeechRecognizer(locale: Locale(identifier: lang)), rec.isAvailable else {
            throw NSError(domain: "SpeechInput", code: 1)
        }
        recognizer = rec
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .mixWithOthers])
        try session.setActive(true, options: .notifyOthersOnDeactivation)
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        request = req
        engine = AVAudioEngine()
        let input = engine.inputNode
        input.removeTap(onBus: 0)
        // Formatet läses efter att ljudet har ställts om till inspelning, så att det stämmer med mikrofonen just nu.
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw NSError(domain: "SpeechInput", code: 2) }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            self?.request?.append(buffer)
        }
        engine.prepare()
        try engine.start()
        task = rec.recognitionTask(with: req) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self = self, self.request === req else { return }
                if let result = result {
                    self.notifyListeners("partial", data: ["text": result.bestTranscription.formattedString, "final": result.isFinal])
                    if result.isFinal { self.finish() }
                } else if error != nil {
                    self.notifyListeners("partial", data: ["text": "", "final": true, "error": true])
                    self.finish()
                }
            }
        }
    }

    private func stopEngine() {
        if engine.isRunning { engine.stop() }
        engine.inputNode.removeTap(onBus: 0)
    }

    private func finish() {
        stopEngine()
        request = nil
        task?.cancel()
        task = nil
        // Tillbaka till uppspelning, så att Glenns svar hörs även på ljudlöst.
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: [.mixWithOthers])
    }
}

// Samma vy som Capacitor, med widgetens tillägg inlagt.
class BridgeViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(WidgetDataPlugin())
        bridge?.registerPluginInstance(TripTrackerPlugin())
        bridge?.registerPluginInstance(TripActivityPlugin())
        bridge?.registerPluginInstance(SpeechInputPlugin())
        bridge?.registerPluginInstance(CalendarEventPlugin())
        // Knapparna Tjänst och Privat i notisen efter en automatisk resa.
        bridge?.notificationRouter.localNotificationHandler = TripTracker.shared
        // iOS 26 lägger en ljus toning under klockan och batteriet när man skrollar. Appen har en egen rubrikrad, så den behövs inte.
        if #available(iOS 26.0, *) {
            webView?.scrollView.topEdgeEffect.isHidden = true
        }
    }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = BridgeViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }

    // Appen syns på skärmen (öppnad, eller via en notis): starta rutan för en automatisk resa som pågår.
    // Med scener anropas inte AppDelegate.applicationDidBecomeActive, så det görs här.
    func sceneDidBecomeActive(_ scene: UIScene) {
        TripTracker.shared.appDidBecomeActive()
    }
}
