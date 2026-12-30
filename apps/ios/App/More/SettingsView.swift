import DraftKit
import SwiftUI

struct SettingsView: View {
    @Environment(\.workspace) private var workspace
    @Environment(\.openURL) private var openURL
    @Environment(Account.self) private var account
    @Environment(Toasts.self) private var toasts
    @AppStorage("appearance") private var appearance = Appearance.system
    @Environment(Pages.self) private var pages
    @State private var analytics: Bool?
    @State private var isSavingAnalytics = false
    @State private var isMakingInvite = false
    @State private var asksToSignOut = false
    @State private var isSigningOut = false
    private var provider: Loaded<ModelProvider> { pages.provider }
    private var invite: Loaded<URL?> { pages.invite }

    var body: some View {
        List {
            Section("Account") {
                HStack(spacing: 12) {
                    Avatar(id: workspace.identity.id, name: workspace.identity.name, size: 44)
                    VStack(alignment: .leading) { Text(workspace.identity.name).fontWeight(.semibold); Text(workspace.identity.email).font(.subheadline).foregroundStyle(Color(.textSecondary)) }
                }
                Button("Open Draft on the web") { openURL(account.environment.webURL) }
            }.listRowBackground(Color(.raised))
            NotificationSettings()
            Section("Draft's agent") {
                if let value = provider.value {
                    Picker("Runs on", selection: Binding(get: { value.provider }, set: save)) {
                        ForEach(value.providers.filter { $0["enabled"]?.bool != false || $0["id"]?.string == value.provider }, id: \.self) { Text($0["label"]?.string ?? "").tag($0["id"]?.string ?? "") }
                    }.disabled(!value.canEdit)
                    if !value.canEdit { Text("Only an admin can change this.").font(.footnote).foregroundStyle(Color(.textSecondary)) }
                } else if provider.error != nil { Button("Could not load this. Try again") { Task { await loadProvider() } } } else { Skeleton("Loading Draft's agent") { HStack { Bone(.body, 70); Spacer(); Bone(.body, 110) } } }
            }.listRowBackground(Color(.raised))
            Section("Team") {
                if let link = invite.value ?? nil { ShareLink("Share your invite link", item: link).accessibilityIdentifier("share-invite") }
                else if invite.value != nil { Button(isMakingInvite ? "Making a link…" : "Make an invite link", action: makeInvite).disabled(isMakingInvite) }
                else if invite.error != nil { Button("Could not load your invite link. Try again") { Task { await loadInvite() } } } else { Skeleton("Loading your invite link") { Bone(.body, 180) } }
            }.listRowBackground(Color(.raised))
            Section("Your data") {
                ExportButton { Text("Export context") }
                Toggle("Share usage data", isOn: Binding(get: { analytics ?? account.sharesUsage }, set: save)).disabled(isSavingAnalytics)
            }.listRowBackground(Color(.raised))
            Section("Appearance") {
                Picker("Appearance", selection: $appearance) { ForEach(Appearance.allCases) { Text($0.label).tag($0) } }.pickerStyle(.segmented).shownInReplay()
            }.listRowBackground(Color(.raised))
            Section {
                Button(isSigningOut ? "Signing out…" : "Sign out", role: .destructive) { if workspace.rooms.hasUnsent || workspace.home.hasUnsent { asksToSignOut = true } else { signOut() } }.disabled(isSigningOut).accessibilityIdentifier("sign-out")
            } footer: {
                let info = Bundle.main.infoDictionary
                Text("Draft \(info?["CFBundleShortVersionString"] as? String ?? "") (\(info?["CFBundleVersion"] as? String ?? ""))\(account.environment.name == "production" ? "" : ", \(account.environment.name)")")
            }.listRowBackground(Color(.raised))
        }
        .page().navigationTitle("Settings")
        .task { async let one: Void = loadProvider(); async let two: Void = loadInvite(); _ = await (one, two) }
        .confirmationDialog("Some messages are not sent", isPresented: $asksToSignOut, titleVisibility: .visible) { Button("Sign out and delete them", role: .destructive, action: signOut) } message: { Text("Signing out deletes everything Draft saved on this phone.") }
    }

    private func loadProvider() async { await provider.load { try await workspace.api.modelProvider() } }
    private func loadInvite() async { await invite.load { try await workspace.api.inviteLink(create: false) } }

    private func save(_ id: String) {
        guard var value = provider.value, value.provider != id else { return }
        let old = value
        value.provider = id
        provider.set(value)
        Task { do { try await workspace.api.save(modelProvider: id) } catch { provider.set(old); toasts.error(error) } }
    }

    private func save(_ isOn: Bool) {
        analytics = isOn
        isSavingAnalytics = true
        Task {
            do { try await account.share(usage: isOn); if isOn { Analytics.track(.consentGranted) } } catch { toasts.show("Could not save your privacy choice. Try again.", isError: true) }
            analytics = nil
            isSavingAnalytics = false
        }
    }

    private func makeInvite() {
        isMakingInvite = true
        Task { do { invite.set(try await workspace.api.inviteLink(create: true)) } catch { toasts.error(error) }; isMakingInvite = false }
    }

    private func signOut() { isSigningOut = true; Task { await account.signOut() } }
}
