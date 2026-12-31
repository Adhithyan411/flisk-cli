/** The demo is handled before Commander, so share its help metadata with completion. */
export declare const DEMO_DESCRIPTION = "Clone, boot and open a small app";
export declare const DEMO_OPTIONS: readonly [readonly ["--dir <path>", "Clone the demo into this directory"], readonly ["--project <path>", "Deprecated alias for --dir <path>"], readonly ["--template <name>", "Name the starter to run (same as flisk <name>)"], readonly ["--keep", "Keep the cloned directory after the demo"], readonly ["--reset", "Remove demo folders and their host dependencies, then exit"], readonly ["--no-docker", "Run the demo as local processes"], readonly ["-y, --yes", "Skip confirmation prompts"], readonly ["--verbose", "Show the error details that commands hide"], readonly ["-h, --help", "Show help"], readonly ["-v, --version", "Show the version number"]];
/** The rows of the `flisk --help` table, including the example each row prints. */
export declare const COMMAND_GROUPS: {
    title: string;
    color: import("chalk").ChalkInstance;
    commands: {
        name: string;
        desc: string;
        alias: string;
    }[];
}[];
/** Every command name and alias that the help table lists. */
export declare function listedCommandNames(): string[];
/** Help for the one-command demo flow, so `flisk demo --help` lists the flags it reads (#4487). */
export declare function showDemoHelp(): void;
export declare function showHelp(): void;
