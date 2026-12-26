package dev.buildmesh.remote

val BUILT_IN_PROMPTS: List<SavedPrompt> = listOf(
    SavedPrompt(
        "builtin:review",
        "Review project quality",
        "Read the project instructions and review the code on this checkout for actionable bugs. Prioritize important workflows and inspect their tests. Report findings with file locations, severity, and concrete failure scenarios. Separate required fixes from optional suggestions. You are a fresh agent; no previous conversation or another agent’s changes are provided.",
    ),
    SavedPrompt(
        "builtin:diagnose",
        "Diagnose a failing check",
        "Find the failing build, test, or lint check in this project. Reproduce the failure, trace its cause, and implement a focused fix. Run the affected checks and explain what changed and any remaining failures.",
    ),
    SavedPrompt(
        "builtin:orient",
        "Explore this project",
        "Read the project instructions and inspect the codebase. Explain the architecture, main workflows, key modules, and how to build and test it. Highlight the best entry points for making changes.",
    ),
    SavedPrompt(
        "builtin:tests",
        "Find missing test coverage",
        "Read the project instructions and inspect the code and tests on this checkout. Identify important behavior that is untested, prioritize realistic failure scenarios, and add focused regression tests. Run the affected tests and summarize the coverage added.",
    ),
)
