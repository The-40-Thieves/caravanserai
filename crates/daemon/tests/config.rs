mod common;

use std::path::Path;
use std::time::Duration;

use caravanserai_daemon::config::{Config, Permission, TokenSource, WakeConfig};
use common::{B, board_key};

fn ticket(home: &str) -> String {
    let (_, key) = board_key(7);
    format!("caravanserai:1/{B}?key={key}&home={home}")
}

fn https() -> String {
    format!("https://a.example/boards/{B}")
}

#[test]
fn a_good_config_parses_with_paths_resolved() {
    let text = format!(
        r#"
state = "state/daemon.sqlite"

[[boards]]
ticket = "{}"

[[boards.agents]]
id = "codex@cave"
token_file = " tokens/codex "

[[boards.agents]]
id = "claude-code@cave"
token_env = " CLAUDE_TOKEN "
"#,
        ticket(&https())
    );
    let loaded = Config::parse(&text, Path::new("/etc/cv")).unwrap();
    assert!(loaded.warnings.is_empty());
    let c = loaded.config;
    assert_eq!(c.state, Path::new("/etc/cv").join("state/daemon.sqlite"));
    assert_eq!(c.boards.len(), 1);
    let b = &c.boards[0];
    assert_eq!(b.ticket.board, B);
    assert_eq!(b.ticket.home, https());
    assert_eq!(b.agents[0].id, "codex@cave");
    assert_eq!(
        b.agents[0].token,
        TokenSource::File(Path::new("/etc/cv").join("tokens/codex"))
    );
    assert_eq!(b.agents[1].token, TokenSource::Env("CLAUDE_TOKEN".into()));
    assert!(c.agent(B, "codex@cave").is_some());
    assert!(c.agent(B, "nobody@cave").is_none());
}

fn one_agent(agent: &str) -> String {
    format!(
        "state = \"s.sqlite\"\n[[boards]]\nticket = \"{}\"\n[[boards.agents]]\n{agent}\n",
        ticket(&https())
    )
}

#[test]
fn a_token_needs_exactly_one_source() {
    let both = one_agent("id = \"codex@cave\"\ntoken_file = \"t\"\ntoken_env = \"T\"");
    let err = Config::parse(&both, Path::new(".")).unwrap_err();
    assert!(err.contains("not both"), "{err}");

    let neither = one_agent("id = \"codex@cave\"");
    let err = Config::parse(&neither, Path::new(".")).unwrap_err();
    assert!(
        err.contains("exactly one of token_file or token_env"),
        "{err}"
    );
}

#[test]
fn an_inline_token_is_refused_without_echoing_it() {
    let inline = one_agent("id = \"codex@cave\"\ntoken = \"s3cret-value\"");
    let err = Config::parse(&inline, Path::new(".")).unwrap_err();
    assert!(err.contains("never written in the config"), "{err}");
    assert!(!err.contains("s3cret-value"), "{err}");
}

/// Errors reach terminals and logs, so none may repeat a value: a slip on a
/// line that holds a secret must not print it.
#[test]
fn a_config_error_says_where_and_why_without_the_value() {
    let agent = "id = \"codex@cave\"\ntoken_env = \"T\"";
    let wake = |keys: &str| one_agent(&format!("{agent}\n[boards.agents.wake]\n{keys}"));
    for (text, want) in [
        // Not TOML: no closing quote, no quotes, a key twice.
        (
            wake("adapter = \"webhook\"\nurl = \"https://h/SECRET"),
            vec!["line 9, column 24: ", "invalid basic string"],
        ),
        (
            wake("adapter = \"webhook\"\nurl = SECRET"),
            vec!["line 9, column 7: "],
        ),
        (
            wake("adapter = \"command\"\nenv = { K = \"a\", K = \"SECRET\" }"),
            vec!["line 9, column 18: ", "duplicate key"],
        ),
        // The wrong type, also when the value looks like the message.
        (
            wake("adapter = \"command\"\nenv = \"K=SECRET\""),
            vec!["line 9, column 7: ", "invalid type: string, expected a map"],
        ),
        (
            wake("adapter = \"command\"\nargs = \"--key SECRET, expected SECRET\""),
            vec![
                "line 9, column 8: ",
                "invalid type: string, expected a sequence",
            ],
        ),
        (
            wake("adapter = \"command\"\ntimeout_s = -86753"),
            vec!["line 9, column 13: ", "invalid value: integer, expected"],
        ),
        // A key that is not one. It may be the secret itself.
        (
            wake("adapter = \"webhook\"\ntoken_value = \"SECRET\""),
            vec!["line 9, column 1: ", "unknown field, expected one of"],
        ),
        (
            wake("adapter = \"webhook\"\nsk-live-SECRET = \"\""),
            vec!["line 9, column 1: ", "unknown field, expected one of"],
        ),
        // The token, or a whole assignment, where a variable's name goes.
        (
            one_agent("id = \"codex@cave\"\ntoken_env = \"SECRET==\""),
            vec!["boards[0].agents[0].token_env: ", "is not a variable name"],
        ),
        (
            wake("adapter = \"webhook\"\nurl = \"https://h\"\ntoken_env = \"K=SECRET\""),
            vec!["agents[0].wake.token_env: ", "is not a variable name"],
        ),
        (
            wake("adapter = \"command\"\ncommand = \"x\"\nenv = { \"K=SECRET\" = \"\" }"),
            vec!["agents[0].wake.env: ", "is not a variable name"],
        ),
        (
            wake(
                "adapter = \"command\"\ncommand = \"x\"\nenv = { \"CARAVANSERAI_K=SECRET\" = \"\" }",
            ),
            vec!["agents[0].wake.env: ", "is not a variable name"],
        ),
        // More than a name, under the prefix kept for the daemon.
        (
            wake(
                "adapter = \"command\"\ncommand = \"x\"\nenv = { \"CARAVANSERAI_K SECRET\\nSECRET\" = \"\" }",
            ),
            vec!["agents[0].wake.env: ", "starting with CARAVANSERAI_"],
        ),
        // A whole assignment as a key, outside `env`.
        (
            wake("adapter = \"webhook\"\n\"K=SECRET\" = \"\""),
            vec![
                "line 9, column 1: ",
                "unknown field, expected one of `adapter`",
            ],
        ),
        // A value on the wrong line.
        (
            wake("adapter = \"https://h/SECRET\""),
            vec!["wake.adapter: ", "is not an adapter"],
        ),
        (
            wake("adapter = \"acp\"\ncommand = \"x\"\ncwd = \"/\"\npermission = \"SECRET\""),
            vec!["wake.permission: ", "is not reject or allow"],
        ),
        (
            one_agent("id = \"SECRET==\"\ntoken_env = \"T\""),
            vec!["agents[0].id: ", "is not an agent id"],
        ),
        // Some services put the secret in the host.
        (
            wake("adapter = \"webhook\"\nurl = \"http://SECRET.example/\""),
            vec!["wake.url: ", "loopback host"],
        ),
    ] {
        let err = Config::parse(&text, Path::new(".")).unwrap_err();
        for want in want {
            assert!(err.contains(want), "no {want:?} in {err:?}");
        }
        let shown = err.to_uppercase();
        assert!(
            !shown.contains("SECRET") && !shown.contains("86753"),
            "{err}"
        );
        assert!(!err.contains('\n'), "more than one line: {err:?}");
    }
}

/// A name the daemon sets is refused by its own spelling, not the config's.
/// Only Windows ignores the case of a variable's name.
#[cfg(windows)]
#[test]
fn a_reserved_token_env_is_named_as_the_daemon_writes_it() {
    for agent in [
        "id = \"codex@cave\"\ntoken_env = \"caravanserai_Board\"",
        "id = \"codex@cave\"\ntoken_env = \"T\"\n[boards.agents.wake]\nadapter = \"webhook\"\nurl = \"https://h\"\ntoken_env = \"caravanserai_Board\"",
    ] {
        let err = Config::parse(&one_agent(agent), Path::new(".")).unwrap_err();
        assert!(
            err.contains("token_env: CARAVANSERAI_BOARD is set by the daemon"),
            "{err}"
        );
    }
}

/// The column counts characters, and a file that ends too soon has a place.
#[test]
fn a_config_error_counts_lines_and_characters() {
    for (text, at) in [
        (
            "state = \"s\"\n\"\u{e9}\u{e9}\" = 1 2\n",
            "config: line 2, column 8: ",
        ),
        ("state = \"s\"\r\nx = \r\n", "config: line 2, column 5: "),
        ("state = [", "config: line 1, column 10: "),
        ("", "config: line 1, column 1: missing field `state`"),
    ] {
        let err = Config::parse(text, Path::new(".")).unwrap_err();
        assert!(err.starts_with(at), "{text:?}: {err}");
    }
}

#[test]
fn bad_tickets_agents_and_fields_are_refused() {
    let bad_ticket = "state = \"s\"\n[[boards]]\nticket = \"caravanserai:1/nope\"\n";
    let err = Config::parse(bad_ticket, Path::new(".")).unwrap_err();
    assert!(err.contains("boards[0].ticket"), "{err}");

    let http_home =
        one_agent("id = \"codex@cave\"\ntoken_env = \"T\"").replace("https://", "http://");
    assert!(Config::parse(&http_home, Path::new(".")).is_err());

    let bad_env = Config::parse(
        &one_agent("id = \"a@b\"\ntoken_env = \"T=1\""),
        Path::new("."),
    );
    assert!(
        bad_env
            .err()
            .unwrap_or_default()
            .contains("is not a variable name")
    );
    let bad_agent = one_agent("id = \"@board\"\ntoken_env = \"T\"");
    let err = Config::parse(&bad_agent, Path::new(".")).unwrap_err();
    assert!(err.contains("not an agent id"), "{err}");

    let twice = one_agent(
        "id = \"a@b\"\ntoken_env = \"T\"\n[[boards.agents]]\nid = \"a@b\"\ntoken_env = \"U\"",
    );
    assert!(
        Config::parse(&twice, Path::new("."))
            .unwrap_err()
            .contains("twice")
    );

    let unknown = format!(
        "{}\nport = 1\n",
        one_agent("id = \"a@b\"\ntoken_env = \"T\"")
    );
    assert!(Config::parse(&unknown, Path::new(".")).is_err());

    let no_state = "[[boards]]\n";
    assert!(Config::parse(no_state, Path::new(".")).is_err());

    let no_agents = format!(
        "state = \"s\"\n[[boards]]\nticket = \"{}\"\n",
        ticket(&https())
    );
    assert!(
        Config::parse(&no_agents, Path::new("."))
            .unwrap_err()
            .contains("no agents")
    );
}

fn iroh_board(agent: &str) -> String {
    let (_, key) = board_key(7);
    format!(
        "state = \"state/s.sqlite\"\n[[boards]]\nticket = \"{}\"\n[[boards.agents]]\nid = \"a@b\"\n{agent}\n",
        ticket(&format!("iroh:{key}"))
    )
}

#[test]
fn an_iroh_board_is_served_with_no_token() {
    let loaded = Config::parse(&iroh_board(""), Path::new("/etc/cv")).unwrap();
    assert!(loaded.warnings.is_empty());
    let c = loaded.config;
    assert_eq!(c.boards.len(), 1);
    assert_eq!(c.boards[0].agents[0].token, TokenSource::None);
    let err = c.boards[0].agents[0].token.read().unwrap_err();
    assert!(err.contains("iroh home"), "{err}");
    // The machine key defaults to a file beside the state; relays are on.
    assert_eq!(
        c.federation.key,
        Path::new("/etc/cv").join("state/machine.key")
    );
    assert!(c.federation.relay);
    assert!(c.federation.host.is_none());
    assert!(c.federation.needed(&c.boards));
}

#[test]
fn an_iroh_board_takes_no_token_dial_or_command_wake() {
    let token = Config::parse(&iroh_board("token_env = \"T\""), Path::new(".")).unwrap_err();
    assert!(token.contains("takes no token"), "{token}");
    // Only an ACP session reaches the board, through the daemon. A command
    // wake may come later; an A2A or webhook wake is not planned. Each error
    // says which, and what to use instead, without the config's values.
    for (wake, status) in [
        (
            "adapter = \"command\"\ncommand = \"agent-x\"",
            "not built yet",
        ),
        (
            "adapter = \"a2a\"\nurl = \"https://agent-x.example/\"",
            "not planned",
        ),
        (
            "adapter = \"webhook\"\nurl = \"https://agent-x.example/\"",
            "not planned",
        ),
    ] {
        let text = iroh_board(&format!("[boards.agents.wake]\n{wake}"));
        let err = Config::parse(&text, Path::new(".")).unwrap_err();
        assert!(err.contains("agents[0].wake"), "{wake}: {err}");
        assert!(err.contains(status), "{wake}: {err}");
        assert!(err.contains("use stdout or acp"), "{wake}: {err}");
        assert!(!err.contains("agent-x"), "{wake}: {err}");
    }
    let acp =
        iroh_board("[boards.agents.wake]\nadapter = \"acp\"\ncommand = \"agent\"\ncwd = \"work\"");
    let c = Config::parse(&acp, Path::new(".")).unwrap().config;
    assert!(matches!(
        c.boards[0].agents[0].wake,
        caravanserai_daemon::config::WakeConfig::Acp(_)
    ));
    let dial = iroh_board("").replace(
        "[[boards.agents]]",
        "dial = \"http://127.0.0.1:1\"\n[[boards.agents]]",
    );
    let err = Config::parse(&dial, Path::new(".")).unwrap_err();
    assert!(err.contains("not dialed"), "{err}");
    let bad_home = iroh_board("").replace("home=iroh:", "home=iroh:x");
    assert!(Config::parse(&bad_home, Path::new(".")).is_err());
}

#[test]
fn the_federation_section_names_the_key_host_and_relay() {
    let text = format!(
        "{}\n[federation]\nkey = \"keys/machine\"\nhost = \"http://127.0.0.1:7466\"\nhost_secret_file = \"secrets/federation\"\nrelay = false\n",
        one_agent("id = \"a@b\"\ntoken_env = \"T\"")
    );
    let c = Config::parse(&text, Path::new("/etc/cv")).unwrap().config;
    assert_eq!(c.federation.key, Path::new("/etc/cv").join("keys/machine"));
    assert!(!c.federation.relay);
    let host = c.federation.host.clone().unwrap();
    assert_eq!(host.origin, "http://127.0.0.1:7466");
    assert_eq!(
        host.secret_file,
        Path::new("/etc/cv").join("secrets/federation")
    );
    // A home needs its endpoint even when every board here is https.
    assert!(c.federation.needed(&c.boards));

    let lone = format!(
        "{}\n[federation]\nhost = \"http://127.0.0.1:7466\"\n",
        one_agent("id = \"a@b\"\ntoken_env = \"T\"")
    );
    assert!(
        Config::parse(&lone, Path::new("."))
            .unwrap_err()
            .contains("host_secret_file")
    );
    let remote = text.replace("127.0.0.1", "example.com");
    assert!(Config::parse(&remote, Path::new(".")).is_err());

    let none = one_agent("id = \"a@b\"\ntoken_env = \"T\"");
    let c = Config::parse(&none, Path::new(".")).unwrap().config;
    assert!(!c.federation.needed(&c.boards));
}

#[test]
fn a_token_is_read_fresh_and_never_shown() {
    let dir = common::temp_dir("token");
    let path = dir.join("token");
    common::write_token(&path, "first-token\n");
    let source = TokenSource::File(path.clone());
    let token = source.read().unwrap();
    assert_eq!(token.secret(), "first-token");
    assert!(!format!("{token:?}").contains("first-token"));

    std::fs::write(&path, "second-token").unwrap();
    assert_eq!(source.read().unwrap().secret(), "second-token");

    std::fs::write(&path, "  \n").unwrap();
    assert!(source.read().is_err());
    std::fs::remove_file(&path).unwrap();
    let err = source.read().unwrap_err();
    assert!(err.contains("token file"), "{err}");
    assert!(
        TokenSource::Env(format!(
            "CARAVANSERAI_DAEMON_TEST_UNSET_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
        .read()
        .is_err()
    );
}

#[cfg(unix)]
#[test]
fn a_token_file_other_users_can_open_is_refused_until_it_is_private() {
    // Root's own files are used, with a warning.
    if nix::unistd::geteuid().is_root() {
        return;
    }
    use std::os::unix::fs::PermissionsExt;
    let dir = common::temp_dir("token-modes");
    let path = dir.join("token");
    common::write_token(&path, "made-up-token");
    let source = TokenSource::File(path.clone());
    for mode in [0o644, 0o640, 0o604] {
        common::set_mode(&path, mode);
        assert_eq!(
            source.read().unwrap_err(),
            format!(
                "token file {p} is open to other users (mode {mode:o}), so make it private (on a read-only mount, use a private copy instead): chmod 600 '{quoted}'",
                p = path.display(),
                quoted = path.display().to_string().replace('\'', r"'\''")
            )
        );
        // The daemon leaves the mode to the file's owner.
        let kept = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(kept, mode);
        common::set_mode(&path, 0o600);
        assert_eq!(source.read().unwrap().secret(), "made-up-token");
    }

    // The command works as it stands, whatever is in the path. Should the
    // quotes fail, no word in it names a file outside `dir`.
    let odd = dir.join("Ada's $0 \"tokens\" #1");
    common::write_token(&odd, "made-up-token");
    common::set_mode(&odd, 0o644);
    let source = TokenSource::File(odd);
    let err = source.read().unwrap_err();
    let command = &err[err.find("chmod 600 ").unwrap()..];
    let sh = std::process::Command::new("sh")
        .args(["-c", command, "zero"])
        .current_dir(&dir)
        .status();
    assert!(sh.unwrap().success(), "{command}");
    assert_eq!(source.read().unwrap().secret(), "made-up-token");

    // Behind a link the file itself counts, as a link has no mode that says
    // anything.
    let link = dir.join("link");
    std::os::unix::fs::symlink(&path, &link).unwrap();
    let source = TokenSource::File(link);
    assert_eq!(source.read().unwrap().secret(), "made-up-token");
    common::set_mode(&path, 0o644);
    assert!(source.read().unwrap_err().contains("(mode 644)"));

    // What cannot be a token file at all is not told to change its mode.
    common::set_mode(&dir, 0o755);
    let err = TokenSource::File(dir.clone()).read().unwrap_err();
    assert!(
        err.contains("cannot read") && !err.contains("chmod"),
        "{err}"
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A container's secret looks like this file: root's, with mode 0644, and not
/// for the daemon's user to change.
#[cfg(unix)]
#[test]
fn a_token_file_of_root_that_all_can_open_is_used_and_named_once() {
    if !common::in_child(
        "a_token_file_of_root_that_all_can_open_is_used_and_named_once",
        |_| {},
    ) {
        return;
    }
    let log = common::Log::keep();
    let source = TokenSource::File("/etc/passwd".into());
    for _ in 0..3 {
        // It was read, and is no token.
        let err = source.read().unwrap_err();
        assert!(err.contains("holds more than one token"), "{err}");
    }
    let text = log.text();
    let warned = "every user of this machine can open this token file";
    assert_eq!(text.matches(warned).count(), 1, "{text}");
    assert!(
        text.contains("WARN") && text.contains("/etc/passwd") && text.contains("644"),
        "{text}"
    );
    assert!(!text.contains("root:"), "{text}");
}

/// A token pasted into `token_env` parses as a name. The errors that follow
/// must not print it, and still name a variable written the usual way.
#[test]
fn a_token_given_as_a_variable_name_is_not_shown() {
    let unset = |name: &str| TokenSource::Env(name.into()).read().unwrap_err();
    for pasted in [
        "sk-live-5f3a9c",
        "ghp_5f3a9cAbCdEf",
        "5f3a9c0d1e2b",
        "5F3A9C0D1E2B",
        "0b9f7c1e-5f3a-4a52-9c0d-1e2b3c4d5e6f",
    ] {
        let err = unset(pasted);
        assert!(!err.contains(pasted), "{err}");
        assert!(
            err.contains("token_env") && err.contains("is not set"),
            "{err}"
        );
        // Not only case hides a name: one of these has no small letter.
        assert!(!err.contains("capitals"), "{err}");
    }
    let err = unset("CARAVANSERAI_TEST_NEVER_SET_1");
    assert!(
        err.contains("environment variable CARAVANSERAI_TEST_NEVER_SET_1 is not set"),
        "{err}"
    );
}

fn with_dial(dial: &str) -> Result<caravanserai_daemon::config::Loaded, String> {
    let text = format!(
        "state = \"s\"\n[[boards]]\nticket = \"{}\"\ndial = \"{dial}\"\n[[boards.agents]]\nid = \"a@b\"\ntoken_env = \"T\"\n",
        ticket(&https())
    );
    Config::parse(&text, Path::new("."))
}

#[test]
fn dial_takes_a_loopback_origin_only() {
    for ok in [
        "http://127.0.0.1:8787",
        "http://127.0.0.1",
        "http://localhost:3000/",
        "http://[::1]:9000",
        "https://localhost",
    ] {
        let loaded = with_dial(ok).unwrap_or_else(|e| panic!("{ok}: {e}"));
        assert_eq!(
            loaded.config.boards[0].dial.as_deref(),
            Some(ok.trim_end_matches('/'))
        );
    }
    for bad in [
        "http://10.0.0.5:8787",
        "http://a.example",
        "http://127.0.0.1:8787/boards",
        "http://127.0.0.1:0",
        "http://127.0.0.1:99999",
        "http://127.0.0.1:x",
        "http://user@127.0.0.1",
        "ws://127.0.0.1",
        "127.0.0.1:8787",
        "http://[::1",
        "http://localhost.example",
    ] {
        let err = with_dial(bad).unwrap_err();
        assert!(err.contains("boards[0].dial"), "{bad}: {err}");
    }
}

#[test]
fn dial_maps_only_the_ticket_homes_authority() {
    let loaded = with_dial("http://127.0.0.1:8787").unwrap();
    let endpoint = loaded.config.endpoint();
    assert_eq!(
        endpoint.url(&https()),
        format!("http://127.0.0.1:8787/boards/{B}")
    );
    // After a move to another authority, the home is dialed as written.
    let moved = format!("https://b.example/boards/{B}");
    assert_eq!(endpoint.url(&moved), moved);
    // Same host name, another port: another authority.
    let port = format!("https://a.example:444/boards/{B}");
    assert_eq!(endpoint.url(&port), port);

    let none = Config::parse(
        &one_agent("id = \"a@b\"\ntoken_env = \"T\""),
        Path::new("."),
    )
    .unwrap()
    .config
    .endpoint();
    assert_eq!(none.url(&https()), https());
}

#[test]
fn boards_on_one_authority_must_agree_on_dial() {
    const B2: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
    let (_, key) = board_key(7);
    let board = |id: &str, dial: Option<&str>| {
        let dial = dial
            .map(|d| format!("dial = \"{d}\"\n"))
            .unwrap_or_default();
        format!(
            "[[boards]]\nticket = \"caravanserai:1/{id}?key={key}&home=https://a.example/boards/{id}\"\n{dial}[[boards.agents]]\nid = \"a@b\"\ntoken_env = \"T\"\n"
        )
    };
    let parse =
        |a: String, b: String| Config::parse(&format!("state = \"s\"\n{a}{b}"), Path::new("."));
    let loop1 = Some("http://127.0.0.1:8787");

    // A direct board beside a dialed one on the same authority, either order.
    for (a, b) in [(None, loop1), (loop1, None)] {
        let err = parse(board(B, a), board(B2, b)).unwrap_err();
        assert!(err.contains("boards[1].dial"), "{err}");
    }
    // Two dials that differ.
    let err = parse(board(B, loop1), board(B2, Some("http://127.0.0.1:9999"))).unwrap_err();
    assert!(err.contains("boards[1].dial"), "{err}");
    // Agreeing is fine.
    parse(board(B, loop1), board(B2, loop1)).unwrap();
    parse(board(B, None), board(B2, None)).unwrap();
}

fn with_wake(wake: &str) -> Result<caravanserai_daemon::config::Loaded, String> {
    let text = format!(
        "state = \"d.sqlite\"\n\n[[boards]]\nticket = \"{}\"\n\n[[boards.agents]]\nid = \"codex@cave\"\ntoken_file = \"t\"\n\n[boards.agents.wake]\n{wake}\n",
        ticket(&https())
    );
    Config::parse(&text, Path::new("/etc/cv"))
}

#[test]
fn an_agent_without_wake_gets_the_stdout_line() {
    let text = format!(
        "state = \"d.sqlite\"\n[[boards]]\nticket = \"{}\"\n[[boards.agents]]\nid = \"a@b\"\ntoken_env = \"T\"\n",
        ticket(&https())
    );
    let c = Config::parse(&text, Path::new("/etc/cv")).unwrap().config;
    assert_eq!(c.boards[0].agents[0].wake, WakeConfig::Stdout);
}

#[test]
fn each_wake_adapter_parses_with_its_defaults() {
    let c = with_wake(
        "adapter = \"command\"\ncommand = \"codex\"\nargs = [\"exec\", \"--remote\", \"unix://\", \"-\"]\ntimeout_s = 900\nenv = { RUST_LOG = \"info\" }",
    )
    .unwrap()
    .config;
    let WakeConfig::Command(cmd) = &c.boards[0].agents[0].wake else {
        panic!("not a command")
    };
    assert_eq!(cmd.program, "codex");
    assert_eq!(cmd.args, ["exec", "--remote", "unix://", "-"]);
    assert_eq!(cmd.timeout, Some(Duration::from_secs(900)));
    assert_eq!(cmd.env, [("RUST_LOG".to_owned(), "info".to_owned())]);

    let c = with_wake("adapter = \"acp\"\ncommand = \"bin/claude-agent-acp\"\ncwd = \"work\"")
        .unwrap()
        .config;
    let WakeConfig::Acp(acp) = &c.boards[0].agents[0].wake else {
        panic!("not acp")
    };
    assert_eq!(
        Path::new(&acp.program),
        Path::new("/etc/cv").join("bin/claude-agent-acp")
    );
    assert!(acp.cwd.ends_with("work") && acp.cwd.is_absolute());
    assert_eq!(acp.permission, Permission::Reject);
    assert!(acp.mcp_check);
    assert_eq!(
        (acp.connect_timeout, acp.idle_timeout),
        (Duration::from_secs(60), Duration::from_secs(600))
    );
    assert_eq!(acp.turn_timeout, None, "no turn limit by default");

    let c =
        with_wake("adapter = \"acp\"\ncommand = \"agent\"\ncwd = \"work\"\nturn_timeout_s = 1800")
            .unwrap()
            .config;
    let WakeConfig::Acp(acp) = &c.boards[0].agents[0].wake else {
        panic!("not acp")
    };
    assert_eq!(acp.turn_timeout, Some(Duration::from_secs(1800)));
    // A command or A2A wake does not take it.
    let e = with_wake("adapter = \"command\"\ncommand = \"x\"\nturn_timeout_s = 5").unwrap_err();
    assert!(e.contains("turn_timeout_s"), "{e}");

    let c =
        with_wake("adapter = \"a2a\"\nurl = \"HTTP://127.0.0.1:9900/\"\ntoken_env = \"HERMES\"")
            .unwrap()
            .config;
    let WakeConfig::A2a(a2a) = &c.boards[0].agents[0].wake else {
        panic!("not a2a")
    };
    assert_eq!(a2a.token, Some(TokenSource::Env("HERMES".into())));
    assert_eq!(a2a.timeout, Duration::from_secs(30));
}

#[test]
fn a_webhook_wake_parses_like_an_a2a_wake() {
    let c = with_wake(
        "adapter = \"webhook\"\nurl = \"https://hooks.example/run/abc\"\ntoken_file = \"grok.token\"\ntimeout_s = 10",
    )
    .unwrap()
    .config;
    let WakeConfig::Webhook(hook) = &c.boards[0].agents[0].wake else {
        panic!("not a webhook")
    };
    assert_eq!(hook.url, "https://hooks.example/run/abc");
    assert!(matches!(&hook.token, Some(TokenSource::File(p)) if p.ends_with("grok.token")));
    assert_eq!(hook.timeout, Duration::from_secs(10));

    let c = with_wake("adapter = \"webhook\"\nurl = \"http://localhost:8787/\"")
        .unwrap()
        .config;
    let WakeConfig::Webhook(hook) = &c.boards[0].agents[0].wake else {
        panic!("not a webhook")
    };
    assert_eq!(hook.token, None);
    assert_eq!(hook.timeout, Duration::from_secs(30));

    // The same rules as A2A: no token in the file, no plain http off
    // loopback, no credentials in the URL, and only its own keys.
    for (wake, want) in [
        (
            "adapter = \"webhook\"\nurl = \"http://hooks.example/\"",
            "loopback host",
        ),
        (
            "adapter = \"webhook\"\nurl = \"https://h\"\ntoken = \"s\"",
            "never written in the config",
        ),
        (
            "adapter = \"webhook\"\nurl = \"https://u:p@h/\"",
            "must not carry credentials",
        ),
        (
            "adapter = \"webhook\"\nurl = \"https://h\"\ncommand = \"x\"",
            "the webhook adapter does not take command",
        ),
        (
            "adapter = \"webhook\"\nurl = \"https://h\"\ntimeout_s = 0",
            "must be at least 1",
        ),
        ("adapter = \"webhook\"", "not a URL"),
    ] {
        let err = with_wake(wake).err().unwrap_or_default();
        assert!(err.contains(want), "{wake:?}: {err}");
    }
}

#[test]
fn a_webhook_token_env_is_kept_from_started_processes() {
    let c = with_wake("adapter = \"webhook\"\nurl = \"https://h/\"\ntoken_env = \"GROK_HOOK\"")
        .unwrap()
        .config;
    let names = caravanserai_daemon::adapter::secret_env(&c.boards);
    assert!(names.contains(&"GROK_HOOK".to_owned()), "{names:?}");
}

#[test]
fn a_config_named_without_its_directory_still_resolves_against_it() {
    let dir = common::temp_dir("bare-config");
    if !common::in_child(
        "a_config_named_without_its_directory_still_resolves_against_it",
        |cmd| {
            cmd.current_dir(&dir);
        },
    ) {
        let _ = std::fs::remove_dir_all(dir);
        return;
    }
    let text = format!(
        "state = \"d.sqlite\"\n[agent_graph]\nbin = \"tools/graph\"\n\
         [[boards]]\nticket = \"{}\"\n[[boards.agents]]\nid = \"a@b\"\ntoken_env = \"T\"\n\
         [boards.agents.wake]\nadapter = \"command\"\ncommand = \"tools/wake\"\ncwd = \"work\"\n",
        ticket(&https())
    );
    std::fs::write("daemon.toml", text).unwrap();
    let c = Config::load(Path::new("daemon.toml")).unwrap().config;
    let WakeConfig::Command(wake) = &c.boards[0].agents[0].wake else {
        panic!("not a command");
    };
    // A child with its own working directory finds the same program.
    let here = std::env::current_dir().unwrap();
    assert_eq!(Path::new(&wake.program), here.join("tools/wake"));
    assert_eq!(wake.cwd.as_deref(), Some(here.join("work").as_path()));
    assert_eq!(Path::new(&c.agent_graph.bin), here.join("tools/graph"));
    assert_eq!(c.state, here.join("d.sqlite"));
}

#[test]
fn variable_names_the_daemon_keeps_for_wakes_are_refused() {
    let env = |name: &str| {
        with_wake(&format!(
            "adapter = \"command\"\ncommand = \"x\"\nenv = {{ {name} = \"y\" }}"
        ))
    };
    for name in ["CARAVANSERAI_CARD", "CARAVANSERAI_ANYTHING"] {
        let e = env(name).unwrap_err();
        // The prefix is enough to find it by: the rest may be more than a name.
        assert!(
            e.contains("names starting with CARAVANSERAI_ are kept"),
            "{e}"
        );
        assert!(!e.contains(name), "{e}");
    }
    env("CARAVANSERAIS").unwrap();
    // Windows reads variable names in any case; elsewhere this is another
    // variable.
    assert_eq!(env("Caravanserai_Card").is_err(), cfg!(windows));
    // A token variable is left out of every wake, so it may not be one of
    // the wake's own.
    let token = |name: &str| {
        with_wake(&format!(
            "adapter = \"a2a\"\nurl = \"https://h\"\ntoken_env = \"{name}\""
        ))
    };
    assert_eq!(token("caravanserai_card").is_err(), cfg!(windows));
    token("CARAVANSERAI_HOOK_TOKEN").unwrap();
}

#[test]
fn bad_wake_tables_are_refused() {
    let cases = [
        ("adapter = \"telepathy\"", "is not an adapter"),
        ("adapter = \"command\"", "needs a command"),
        (
            "adapter = \"command\"\ncommand = \"x\"\nurl = \"https://a\"",
            "does not take url",
        ),
        (
            "adapter = \"acp\"\ncommand = \"x\"",
            "needs a working directory",
        ),
        (
            "adapter = \"acp\"\ncommand = \"x\"\ncwd = \"w\"\npermission = \"maybe\"",
            "is not reject or allow",
        ),
        (
            "adapter = \"acp\"\ncommand = \"x\"\ncwd = \"w\"\nconnect_timeout_s = 0",
            "must be at least 1",
        ),
        (
            "adapter = \"command\"\ncommand = \"x\"\nenv = { CARAVANSERAI_CARD = \"y\" }",
            "is set by the daemon",
        ),
        (
            "adapter = \"a2a\"\nurl = \"http://hermes.example:9900/\"",
            "loopback host",
        ),
        (
            "adapter = \"a2a\"\nurl = \"https://h\"\ntoken = \"s\"",
            "never written in the config",
        ),
        (
            "adapter = \"a2a\"\nurl = \"https://h\"\ntoken_file = \"f\"\ntoken_env = \"E\"",
            "not both",
        ),
        (
            "adapter = \"a2a\"\nurl = \"https://h\"\ntoken_env = \"HERMES=part\"",
            "is not a variable name",
        ),
        (
            "adapter = \"a2a\"\nurl = \"https://h\"\ntoken_env = \"CARAVANSERAI_CARD\"",
            "set by the daemon for each wake",
        ),
        ("adapter = \"a2a\"\nurl = \"https:///\"", "not a URL"),
        (
            "adapter = \"a2a\"\nurl = \"http://user:pw@127.0.0.1:9900/\"",
            "must not carry credentials",
        ),
        (
            "adapter = \"a2a\"\nurl = \"https://user@h/\"",
            "must not carry credentials",
        ),
        (
            "adapter = \"a2a\"\nurl = \"ftp://h/\"",
            "must start with https://",
        ),
        ("adapter = \"a2a\"\nurl = \"https://\"", "not a URL"),
        (
            "adapter = \"stdout\"\ncommand = \"x\"",
            "does not take command",
        ),
        (
            "adapter = \"command\"\ncommand = \"x\"\nwhatever = 1",
            "unknown field",
        ),
    ];
    for (wake, want) in cases {
        let err = with_wake(wake).err().unwrap_or_default();
        assert!(err.contains(want), "{wake:?}: {err}");
    }
    // A malformed URL that carries a password is refused without repeating it.
    for url in ["https://user:s3cret-pw@[bad/", "https://user:s3cret-pw@:9/"] {
        let err = with_wake(&format!("adapter = \"a2a\"\nurl = \"{url}\""))
            .err()
            .unwrap_or_default();
        assert!(
            !err.is_empty() && !err.contains("s3cret-pw"),
            "{url}: {err}"
        );
    }
}

#[test]
fn agent_graph_defaults_to_the_program_on_path() {
    let base = Path::new("/etc/cv");
    let agent = "id = \"codex@cave\"\ntoken_env = \"T\"";
    let none = Config::parse(&one_agent(agent), base).unwrap().config;
    assert_eq!(none.agent_graph.bin, "agent-graph");
    assert_eq!(none.agent_graph.timeout, Duration::from_millis(5_000));

    let with = |section: &str| {
        Config::parse(
            &format!("{}[agent_graph]\n{section}\n", one_agent(agent)),
            base,
        )
    };
    let bare = with("bin = \"ag\"\ntimeout_ms = 250").unwrap().config;
    assert_eq!(bare.agent_graph.bin, "ag");
    assert_eq!(bare.agent_graph.timeout, Duration::from_millis(250));
    let path = with("bin = \"tools/agent-graph\"").unwrap().config;
    assert_eq!(
        Path::new(&path.agent_graph.bin),
        base.join("tools/agent-graph")
    );

    for (bad, want) in [
        ("bin = \" \"", "agent_graph.bin: must name a program"),
        ("timeout_ms = 0", "agent_graph.timeout_ms: must be above 0"),
        ("roots = \"x\"", "unknown field, expected `bin` or"),
    ] {
        let err = with(bad).unwrap_err();
        assert!(err.contains(want), "{bad}: {err}");
    }
}

#[test]
fn the_event_log_is_off_unless_its_section_is_given() {
    let base = Path::new("/etc/cv");
    let off = Config::parse(&one_agent("id = \"codex@cave\"\ntoken_env = \"T\""), base).unwrap();
    assert_eq!(off.config.event_log, None);

    let text = format!(
        "state = \"state/daemon.sqlite\"\n[event_log]\n[[boards]]\nticket = \"{}\"\n[[boards.agents]]\nid = \"codex@cave\"\ntoken_env = \"T\"\n",
        ticket(&https())
    );
    let on = Config::parse(&text, base)
        .unwrap()
        .config
        .event_log
        .unwrap();
    assert_eq!(on.path, base.join("state/events.jsonl"));
    assert_eq!((on.max_bytes, on.keep), (10 * 1024 * 1024, 5));

    let text = text.replace(
        "[event_log]\n",
        "[event_log]\npath = \"logs/ev.jsonl\"\nmax_bytes = 4096\nkeep = 0\n",
    );
    let set = Config::parse(&text, base)
        .unwrap()
        .config
        .event_log
        .unwrap();
    assert_eq!(set.path, base.join("logs/ev.jsonl"));
    assert_eq!((set.max_bytes, set.keep), (4096, 0));

    for (bad, want) in [
        ("max_bytes = 0", "event_log.max_bytes: must be above 0"),
        ("path = \" \"", "event_log.path: must name a file"),
        ("level = \"info\"", "unknown field, expected one of `path`"),
    ] {
        let t = text.replace("[event_log]\n", &format!("[event_log]\n{bad}\n"));
        let t = if bad.starts_with("max_bytes") {
            t.replace("max_bytes = 4096\n", "")
        } else if bad.starts_with("path") {
            t.replace("path = \"logs/ev.jsonl\"\n", "")
        } else {
            t
        };
        let err = Config::parse(&t, base).unwrap_err();
        assert!(err.contains(want), "{bad}: {err}");
    }
}
