import DraftKit
import SwiftUI

struct RootView: View {
    @Environment(Account.self) private var account

    var body: some View {
        Group {
            switch account.phase {
            // It lasts only when somebody is signed in, and they land on Home.
            case .launching:
                NavigationStack {
                    Skeleton("Opening Draft") {
                        VStack(spacing: 24) { BoneBlock(height: 32, radius: 8); CardBones(); Spacer(minLength: 0) }.padding(.horizontal, 16).padding(.top, 8)
                    }.background(Color(.background)).navigationTitle("Home").navigationBarTitleDisplayMode(.inline)
                }
            case .signedOut(let notice): SignInView(notice: notice)
            case .open(let workspace): MainTabs(workspace: workspace).id(ObjectIdentifier(workspace))
            case .joinUnfinished:
                Blocked(icon: "person.badge.clock", title: "Finish joining on the web", text: "Your account needs a few more details before you can use Draft here.", link: ("Finish on the web", "welcome"))
            case .noWorkspace: Blocked(icon: "building.2", title: "Your team has no workspace yet", text: "Set one up on the web, then check again.", link: ("Open Draft on the web", ""))
            case .disabled: Blocked(icon: "lock", title: "You no longer have access to this workspace", text: "Ask an admin of your team if this is a mistake.", link: nil)
            case .unreachable: Blocked(icon: "wifi.slash", title: "Draft can't be reached", text: "Check your connection and try again.", link: nil)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(.background))
    }
}

private struct Blocked: View {
    let icon: String, title: String, text: String
    let link: (label: String, path: String)?
    @Environment(Account.self) private var account
    @Environment(\.openURL) private var openURL
    @State private var isChecking = false

    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: icon)
        } description: { Text(text) } actions: {
            if let link { Button(link.label) { openURL(account.environment.webURL.appending(path: link.path)) }.buttonStyle(PrimaryButton()) }
            Button("Check again") {
                isChecking = true
                Task { await account.verify(); isChecking = false }
            }.disabled(isChecking).accessibilityIdentifier("check-again")
            Button("Sign out", role: .destructive) { Task { await account.signOut() } }
        }
    }
}

struct SignInView: View {
    let notice: String?
    @Environment(Account.self) private var account
    @Environment(\.openURL) private var openURL
    @State private var email = ""
    @State private var password = ""
    @State private var problem: String?
    @FocusState private var focus: Field?
    private enum Field { case email, password }

    private var canSubmit: Bool { !account.isBusy && email.contains("@") && !password.isEmpty }

    var body: some View {
        ScrollView {
            VStack(spacing: 20) {
                RoundedRectangle(cornerRadius: 18, style: .continuous).fill(LinearGradient.brand).frame(width: 72, height: 72).padding(.top, 72).accessibilityHidden(true)
                Text("Sign in to Draft").font(.title.bold())
                if let notice, problem == nil { Text(notice).foregroundStyle(Color(.textSecondary)) }
                Button { submit("google") { () async throws(Account.SignInProblem) in try await account.signInWithGoogle() } } label: { Text("Continue with Google").frame(maxWidth: .infinity) }
                    .buttonStyle(SecondaryButton()).accessibilityIdentifier("sign-in-google")
                Text("or").font(.footnote).foregroundStyle(Color(.textSecondary))
                VStack(spacing: 12) {
                    TextField("Email", text: $email).textContentType(.username).keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .focused($focus, equals: .email).submitLabel(.next).onSubmit { focus = .password }.accessibilityIdentifier("sign-in-email")
                    SecureField("Password", text: $password).textContentType(.password)
                        .focused($focus, equals: .password).submitLabel(.go).onSubmit(signIn).accessibilityIdentifier("sign-in-password")
                }
                .textFieldStyle(BoxField())
                if let problem { Text(problem).font(.callout).foregroundStyle(Color(.bad)).frame(maxWidth: .infinity, alignment: .leading).accessibilityIdentifier("sign-in-problem") }
                Button(action: signIn) {
                    Group { if account.isBusy { ProgressView().tint(Color(.onFill)) } else { Text("Sign in") } }.frame(maxWidth: .infinity)
                }
                .buttonStyle(PrimaryButton()).disabled(!canSubmit).accessibilityIdentifier("sign-in-submit")
                Button("New to Draft? Sign up on the web") { openURL(account.environment.webURL) }.font(.footnote)
            }
            .disabled(account.isBusy)
            .padding(.horizontal, 24).padding(.bottom, 24)
            .frame(maxWidth: 480).frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private func signIn() {
        guard canSubmit else { return }
        submit("email") { () async throws(Account.SignInProblem) in try await account.signIn(email: email, password: password) }
    }

    private func submit(_ method: String, _ work: @escaping () async throws(Account.SignInProblem) -> Void) {
        focus = nil
        problem = nil
        Task {
            do { try await work(); Analytics.track(.signedIn(method: method)) } catch let error as Account.SignInProblem {
                problem = switch error {
                case .wrongPassword: "That email and password don't match."
                case .unconfirmedEmail: "Check your email for a link to confirm your address, then sign in."
                case .offline: "Connect to the internet to sign in."
                case .cancelled: nil
                case .other: "Could not sign in. Try again."
                }
            }
        }
    }
}
