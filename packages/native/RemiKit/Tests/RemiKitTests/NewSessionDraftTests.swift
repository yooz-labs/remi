import Foundation
import Testing
@testable import RemiKit

@MainActor
@Suite struct NewSessionDraftTests {
    @Test func initializesFromFirstMachineAndRecentRepository() {
        let draft = makeDraft()

        #expect(draft.machineID == "studio:18765")
        #expect(draft.repository == "/src/remi")
        #expect(draft.availableHarnesses == ["claude", "codex"])
        #expect(draft.workspaceCapable)
    }

    @Test func workspaceActionPrefillsItsExactMachineAndDirectory() {
        var studio = MachineState(
            endpoint: MachineEndpoint(host: "studio", port: 18765),
            displayName: "Studio"
        )
        studio.capabilities = ["workspaces"]
        var laptop = MachineState(
            endpoint: MachineEndpoint(host: "laptop", port: 18765),
            displayName: "Laptop"
        )
        laptop.capabilities = ["workspaces"]

        let draft = NewSessionDraft(
            machines: [studio, laptop],
            recentRepositoriesByMachine: [:],
            preferredMachineID: laptop.id,
            preferredRepository: "/src/exact-worktree"
        )

        #expect(draft.machineID == laptop.id)
        #expect(draft.repository == "/src/exact-worktree")
    }

    @Test func changingMachineReplacesRepositoryAndRepairsCapabilities() {
        let draft = makeDraft()
        draft.repository = "/manual/path"
        draft.harness = "codex"
        draft.createsWorktree = true

        draft.machineID = "legacy:18765"

        #expect(draft.repository == "/srv/project")
        #expect(draft.harness == "claude")
        #expect(!draft.createsWorktree)
        #expect(!draft.workspaceCapable)
    }

    @Test func changingBetweenWorkspaceMachinesPreservesWorktreeMode() {
        let draft = makeDraft(includeSecondWorkspaceMachine: true)
        draft.createsWorktree = true
        draft.branch = "feature/native"

        draft.machineID = "laptop:18765"

        #expect(draft.repository == "/src/client")
        #expect(draft.createsWorktree)
        #expect(draft.harness == "claude")
        #expect(draft.destinationSummary == "New worktree on feature/native")
    }

    @Test func sameMachineAssignmentPreservesManualRepository() {
        let draft = makeDraft()
        draft.repository = "/manual/path"
        draft.machineID = draft.machineID
        #expect(draft.repository == "/manual/path")
    }

    @Test func validatesAndNormalizesWorkspaceSubmission() throws {
        let draft = makeDraft()
        draft.repository = "  /src/remi  "
        draft.createsWorktree = true
        draft.branch = "  feature/native  "
        draft.base = "  develop  "
        draft.model = "  opus  "

        let submission = try #require(draft.submission)
        #expect(submission.directory == "/src/remi")
        #expect(submission.arguments == ["--model", "opus"])
        #expect(submission.workspace == WorkspaceRequest(
            repository: "/src/remi",
            worktree: WorktreeRequest(branch: "feature/native", base: "develop")
        ))
        #expect(draft.destinationSummary == "New worktree on feature/native")
    }

    @Test func mainWorktreeSubmissionOmitsWorktreeRequest() throws {
        let draft = makeDraft()
        draft.createsWorktree = false

        let submission = try #require(draft.submission)
        #expect(submission.workspace == WorkspaceRequest(repository: "/src/remi", worktree: nil))
        #expect(draft.destinationSummary == "Repository’s main worktree")
    }

    @Test func blankOptionalBaseIsOmitted() throws {
        let draft = makeDraft()
        draft.createsWorktree = true
        draft.branch = "feature/native"
        draft.base = "  \n"

        let submission = try #require(draft.submission)
        #expect(submission.workspace?.worktree?.base == nil)
    }

    @Test func legacyMachineBuildsDirectoryOnlySubmission() throws {
        let draft = makeDraft()
        draft.machineID = "legacy:18765"

        let submission = try #require(draft.submission)
        #expect(submission.directory == "/srv/project")
        #expect(submission.workspace == nil)
        #expect(draft.destinationSummary == "Existing directory")
    }

    @Test func worktreeRequiresBranchAndEmptyHarnessListFallsBack() {
        let draft = makeDraft(emptyHarnesses: true)
        #expect(draft.availableHarnesses == ["claude"])
        draft.createsWorktree = true
        draft.branch = "  "
        #expect(!draft.canCreate)
        #expect(draft.submission == nil)
        #expect(draft.destinationSummary == "Branch required for new worktree")
    }

    @Test func agyHarnessDisplaysAntigravityAndSubmitsSelectedHarness() throws {
        #expect(NewSessionDraft.harnessName("claude") == "Claude Code")
        #expect(NewSessionDraft.harnessName("codex") == "Codex")
        #expect(NewSessionDraft.harnessName("agy") == "Antigravity")

        var studio = MachineState(
            endpoint: MachineEndpoint(host: "studio", port: 18765),
            displayName: "Studio"
        )
        studio.harnesses = ["claude", "codex", "agy"]
        let draft = NewSessionDraft(
            machines: [studio],
            recentRepositoriesByMachine: [
                studio.id: [RecentRepository(repository: "/src/remi", name: "remi", lastUsedAt: "now")],
            ]
        )
        #expect(draft.availableHarnesses == ["claude", "codex", "agy"])
        draft.harness = "agy"
        let submission = try #require(draft.submission)
        #expect(submission.harness == "agy")
    }

    @Test func agyOnlyMachineInitializesToAgyAndSwitchingAwayRepairsHarness() throws {
        var agyOnly = MachineState(
            endpoint: MachineEndpoint(host: "agy-box", port: 18765),
            displayName: "AgyBox"
        )
        agyOnly.harnesses = ["agy"]

        var claudeOnly = MachineState(
            endpoint: MachineEndpoint(host: "claude-box", port: 18765),
            displayName: "ClaudeBox"
        )
        claudeOnly.harnesses = ["claude"]

        var codexOnly = MachineState(
            endpoint: MachineEndpoint(host: "codex-box", port: 18765),
            displayName: "CodexBox"
        )
        codexOnly.harnesses = ["codex"]

        let draft = NewSessionDraft(
            machines: [agyOnly, claudeOnly, codexOnly],
            recentRepositoriesByMachine: [
                agyOnly.id: [RecentRepository(repository: "/src/agy", name: "agy", lastUsedAt: "now")],
                claudeOnly.id: [RecentRepository(repository: "/src/claude", name: "claude", lastUsedAt: "now")],
                codexOnly.id: [RecentRepository(repository: "/src/codex", name: "codex", lastUsedAt: "now")],
            ]
        )

        #expect(draft.availableHarnesses == ["agy"])
        #expect(draft.harness == "agy")
        let agySubmission = try #require(draft.submission)
        #expect(agySubmission.harness == "agy")

        // Switching to a machine without agy repairs the selected harness to its default.
        draft.machineID = claudeOnly.id
        #expect(draft.availableHarnesses == ["claude"])
        #expect(draft.harness == "claude")
        let claudeSubmission = try #require(draft.submission)
        #expect(claudeSubmission.harness == "claude")

        // Switching back to agy, choosing agy, then switching to codex-only repairs to codex.
        draft.machineID = agyOnly.id
        #expect(draft.harness == "agy")
        draft.machineID = codexOnly.id
        #expect(draft.availableHarnesses == ["codex"])
        #expect(draft.harness == "codex")
    }

    @Test func agyProfileReasonUsesAnAntigravityGrammar() throws {
        let draft = makeDraft()
        draft.harness = "agy"

        let route = AccountProfileRoute(
            machineID: draft.machineID,
            endpoint: MachineEndpoint(host: "studio", port: 18765),
            lifetime: UUID(),
            generation: UUID(),
            admission: UUID()
        )
        let ticket = AccountProfileLookupTicket(
            requestID: "req-agy",
            route: route,
            directory: "/src/remi"
        )

        let claudeOnlyResponse = try JSONDecoder().decode(
            SessionProfilesResponseMessage.self,
            from: FixtureConformanceTests.edited(
                "session_profiles_response",
                [
                    "requestId": "req-agy",
                    "profiles": [["id": "work", "label": "Work", "harnesses": ["claude"]]],
                    "default": ["id": "work", "source": "folder"],
                ]
            )
        )
        draft.profileLookup = .ready(ticket, claudeOnlyResponse)
        draft.selectedProfileID = nil
        #expect(
            draft.profileReason
                == "No profile this machine offers can start an Antigravity session here."
        )

        let mappedClaudeDefaultResponse = try JSONDecoder().decode(
            SessionProfilesResponseMessage.self,
            from: FixtureConformanceTests.edited(
                "session_profiles_response",
                [
                    "requestId": "req-agy",
                    "profiles": [
                        ["id": "default", "label": "Default sign-in", "harnesses": ["claude", "codex", "agy"]],
                        ["id": "work", "label": "Work", "harnesses": ["claude"]],
                    ],
                    "default": ["id": "work", "source": "folder"],
                ]
            )
        )
        draft.profileLookup = .ready(ticket, mappedClaudeDefaultResponse)
        draft.selectedProfileID = nil
        #expect(
            draft.profileReason
                == "This folder's profile cannot start an Antigravity session here. Choose a profile."
        )
    }

    private func makeDraft(
        emptyHarnesses: Bool = false,
        includeSecondWorkspaceMachine: Bool = false
    ) -> NewSessionDraft {
        var studio = MachineState(
            endpoint: MachineEndpoint(host: "studio", port: 18765),
            displayName: "Studio"
        )
        studio.capabilities = ["workspaces"]
        studio.harnesses = emptyHarnesses ? [] : ["claude", "codex"]

        var legacy = MachineState(
            endpoint: MachineEndpoint(host: "legacy", port: 18765),
            displayName: "Legacy"
        )
        legacy.harnesses = ["claude"]

        var machines = [studio, legacy]
        var repositories = [
            studio.id: [RecentRepository(repository: "/src/remi", name: "remi", lastUsedAt: "now")],
            legacy.id: [RecentRepository(repository: "/srv/project", name: "project", lastUsedAt: "now")],
        ]
        if includeSecondWorkspaceMachine {
            var laptop = MachineState(
                endpoint: MachineEndpoint(host: "laptop", port: 18765),
                displayName: "Laptop"
            )
            laptop.capabilities = ["workspaces"]
            laptop.harnesses = ["claude"]
            machines.append(laptop)
            repositories[laptop.id] = [
                RecentRepository(repository: "/src/client", name: "client", lastUsedAt: "now"),
            ]
        }

        return NewSessionDraft(
            machines: machines,
            recentRepositoriesByMachine: repositories
        )
    }
}
