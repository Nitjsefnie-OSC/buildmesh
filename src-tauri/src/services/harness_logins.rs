//! The stored model and its pure rules live in
//! [`crate::preferences::harness_logins`]; this module owns the filesystem and
//! process side effects.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use ts_rs::TS;

use crate::preferences::harness_logins::{
    self as model, HarnessLogin, LoginHarness, DEFAULT_LOGIN_ID, LOGIN_HARNESSES,
};

/// How long a sign-in may wait for the browser before it is abandoned.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct LoginIdentity {
    pub signed_in: bool,
    pub email: Option<String>,
    pub plan: Option<String>,
    pub subscription: Option<String>,
}

fn default_home(harness: &LoginHarness) -> PathBuf {
    if harness == &model::MCODE {
        crate::env::minimax_data_dir()
    } else {
        crate::env::codex_dir()
    }
}

fn read_identity(harness: &LoginHarness, home: &Path) -> LoginIdentity {
    if harness == &model::MCODE {
        super::mcode_login::read_login_identity(home)
    } else {
        super::usage::adapters::codex::read_login_identity(home)
    }
}

fn command_for(harness: &LoginHarness, executable: &Path, home: &Path) -> Command {
    let mut command = crate::process_util::command_no_window(executable);
    if harness == &model::MCODE {
        crate::agent::provider::adapters::mcode::bind_data_dir(&mut command, home);
    } else {
        command.env("CODEX_HOME", home);
    }
    command.stdin(Stdio::null());
    command
}

/// One login as the settings pane shows it.
#[derive(Debug, Clone, Serialize, TS, PartialEq, Eq)]
#[ts(export, export_to = "HarnessLoginStatus.ts")]
pub struct HarnessLoginStatus {
    pub id: String,
    pub harness_id: String,
    pub label: String,
    pub home: String,
    /// The implicit login that uses the runtime's ordinary home.
    pub is_default: bool,
    pub signed_in: bool,
    pub email: Option<String>,
    pub plan: Option<String>,
    pub same_account_as: Option<String>,
    /// The sign-in in progress (or just finished) for this login.
    pub sign_in: Option<SignInState>,
}

#[derive(Debug, Clone, Serialize, TS, PartialEq, Eq)]
#[ts(export, export_to = "HarnessLoginSignIn.ts")]
pub struct SignInState {
    pub running: bool,
    pub url: Option<String>,
    /// Why the sign-in stopped without signing in.
    pub error: Option<String>,
}

struct SignInSession {
    harness_id: &'static str,
    login_id: String,
    child: Child,
    #[cfg(target_os = "windows")]
    job: Option<crate::process_util::JobHandle>,
    output: Arc<Mutex<SignInOutput>>,
    started: Instant,
    finished: Option<SignInState>,
}

#[derive(Default)]
struct SignInOutput {
    url: Option<String>,
    last_line: Option<String>,
}

static SIGN_IN: Mutex<Option<SignInSession>> = Mutex::new(None);

pub fn list_blocking() -> Result<Vec<HarnessLoginStatus>, String> {
    list_blocking_from(&crate::preferences::ambient_store()?)
}

/// [`list_blocking`] against an explicit store.
///
/// The caller owns the store, so the logins this lists are the ones in *that*
/// profile (issue #1482).
pub fn list_blocking_from(
    store: &crate::preferences::PreferencesStore,
) -> Result<Vec<HarnessLoginStatus>, String> {
    let prefs = store.load()?;
    Ok(list_with(&prefs, default_home, poll_sign_in, read_identity))
}

fn list_with(
    prefs: &crate::preferences::AppPreferences,
    default_home: impl Fn(&LoginHarness) -> PathBuf,
    poll: impl FnOnce() -> Option<(&'static str, String, SignInState)>,
    read: impl Fn(&LoginHarness, &Path) -> LoginIdentity,
) -> Vec<HarnessLoginStatus> {
    let session = poll();
    LOGIN_HARNESSES
        .iter()
        .flat_map(|harness| {
            list_harness(
                harness,
                prefs,
                &default_home(harness),
                session.as_ref(),
                &read,
            )
        })
        .collect()
}

fn list_harness(
    harness: &LoginHarness,
    prefs: &crate::preferences::AppPreferences,
    default_home: &Path,
    session: Option<&(&'static str, String, SignInState)>,
    read: &impl Fn(&LoginHarness, &Path) -> LoginIdentity,
) -> Vec<HarnessLoginStatus> {
    let mut entries: Vec<(HarnessLoginStatus, Option<String>)> = Vec::new();
    entries.push(status_entry(
        harness,
        DEFAULT_LOGIN_ID,
        "Default",
        default_home,
        true,
        read(harness, default_home),
    ));
    for login in model::logins_for(prefs, harness.id) {
        let home = Path::new(&login.home);
        entries.push(status_entry(
            harness,
            &login.id,
            &login.label,
            home,
            false,
            read(harness, home),
        ));
    }
    let labels: Vec<(Option<String>, String)> = entries
        .iter()
        .map(|(status, user)| (user.clone(), status.label.clone()))
        .collect();
    entries
        .into_iter()
        .enumerate()
        .map(|(index, (mut status, user))| {
            status.same_account_as = duplicate_of(index, user.as_deref(), &labels);
            if let Some((harness_id, login_id, state)) = session {
                if *harness_id == harness.id && login_id == &status.id {
                    status.sign_in = Some(state.clone());
                }
            }
            status
        })
        .collect()
}

fn status_entry(
    harness: &LoginHarness,
    id: &str,
    label: &str,
    home: &Path,
    is_default: bool,
    identity: LoginIdentity,
) -> (HarnessLoginStatus, Option<String>) {
    let user = identity
        .signed_in
        .then_some(identity.subscription)
        .flatten();
    (
        HarnessLoginStatus {
            id: id.to_string(),
            harness_id: harness.id.to_string(),
            label: label.to_string(),
            home: home.to_string_lossy().into_owned(),
            is_default,
            signed_in: identity.signed_in,
            email: identity.email,
            plan: identity.plan,
            same_account_as: None,
            sign_in: None,
        },
        user,
    )
}

/// The label of the first *other* login signed in as the same person.
pub(crate) fn duplicate_of(
    index: usize,
    user: Option<&str>,
    labels: &[(Option<String>, String)],
) -> Option<String> {
    let user = user?;
    labels
        .iter()
        .enumerate()
        .find(|(other, (other_user, _))| *other != index && other_user.as_deref() == Some(user))
        .map(|(_, (_, label))| label.clone())
}

pub fn add_blocking(harness_id: &str, label: &str) -> Result<HarnessLogin, String> {
    let harness = model::require_login_harness(harness_id)?;
    add_in_from(
        &crate::preferences::ambient_store()?,
        harness,
        &crate::services::usage::types::home_dir(),
        &default_home(harness),
        label,
    )
}

/// The caller owns the store, so the login this adds is stored in *that*
/// profile (issue #1482).
pub(crate) fn add_in_from(
    store: &crate::preferences::PreferencesStore,
    harness: &LoginHarness,
    user_home: &Path,
    default_home: &Path,
    label: &str,
) -> Result<HarnessLogin, String> {
    let label = model::validate_label(label)?;
    let prefs = store.load()?;
    ensure_label_free(harness, &prefs.harness_logins, None, &label)?;
    let id = model::unique_id_for(&label, &prefs.harness_logins);
    let login = HarnessLogin {
        harness_id: harness.id.to_string(),
        label: label.clone(),
        home: model::managed_home_for(harness, user_home, &id)
            .to_string_lossy()
            .into_owned(),
        id,
    };
    // Create the folder before the preference write, outside the preferences
    // lock: a login is only listed once its home exists.
    model::seed_home(harness, Path::new(&login.home), Some(default_home))?;
    store.try_update(|prefs| {
        ensure_label_free(harness, &prefs.harness_logins, None, &label)?;
        if prefs
            .harness_logins
            .iter()
            .any(|other| other.id == login.id)
        {
            return Err("Another login was added at the same time; try again".into());
        }
        prefs.harness_logins.push(login.clone());
        Ok(())
    })?;
    Ok(login)
}

fn ensure_label_free(
    harness: &LoginHarness,
    logins: &[HarnessLogin],
    except_id: Option<&str>,
    label: &str,
) -> Result<(), String> {
    if logins.iter().any(|login| {
        login.harness_id == harness.id
            && Some(login.id.as_str()) != except_id
            && login.label.eq_ignore_ascii_case(label)
    }) {
        return Err(format!(
            "A {} login named \"{label}\" already exists",
            harness.name
        ));
    }
    Ok(())
}

/// Rename a stored login. Its id and home are unchanged, so nodes that froze
/// it keep resuming in the same home.
pub fn rename_blocking(id: &str, label: &str) -> Result<HarnessLogin, String> {
    rename_blocking_from(&crate::preferences::ambient_store()?, id, label)
}

/// [`rename_blocking`] against an explicit store.
///
/// The caller owns the store, so the login this renames is the one in *that*
/// profile (issue #1482).
pub fn rename_blocking_from(
    store: &crate::preferences::PreferencesStore,
    id: &str,
    label: &str,
) -> Result<HarnessLogin, String> {
    let label = model::validate_label(label)?;
    let mut renamed: Option<HarnessLogin> = None;
    store.try_update(|prefs| {
        let index = prefs
            .harness_logins
            .iter()
            .position(|login| login.id == id)
            .ok_or_else(|| format!("Login '{id}' no longer exists"))?;
        let harness = model::require_login_harness(&prefs.harness_logins[index].harness_id)?;
        ensure_label_free(harness, &prefs.harness_logins, Some(id), &label)?;
        let login = &mut prefs.harness_logins[index];
        login.label = label.clone();
        renamed = Some(login.clone());
        Ok(())
    })?;
    renamed.ok_or_else(|| "The login was not saved".to_string())
}

/// Remove a stored login from the list. Its home folder (and the sessions in
/// it) is left on disk; Launch Configurations that pinned it are unpinned, so
/// they launch with the login picked in the spawn menu, and existing nodes
/// keep their frozen home.
pub fn remove_blocking(id: &str) -> Result<(), String> {
    remove_blocking_from(&crate::preferences::ambient_store()?, id)
}

/// [`remove_blocking`] against an explicit store.
///
/// The caller owns the store, so the login this removes is the one in *that*
/// profile (issue #1482).
pub fn remove_blocking_from(
    store: &crate::preferences::PreferencesStore,
    id: &str,
) -> Result<(), String> {
    for harness in LOGIN_HARNESSES {
        cancel_sign_in_for(harness, id);
    }
    store.try_update(|prefs| {
        let before = prefs.harness_logins.len();
        prefs.harness_logins.retain(|login| login.id != id);
        if prefs.harness_logins.len() == before {
            return Err(format!("Login '{id}' no longer exists"));
        }
        for configuration in &mut prefs.spawn_configurations {
            if configuration.login_id.as_deref() == Some(id) {
                configuration.login_id = None;
            }
        }
        Ok(())
    })?;
    Ok(())
}

pub fn start_sign_in_blocking(harness_id: &str, id: &str) -> Result<SignInState, String> {
    let harness = model::require_login_harness(harness_id)?;
    let home = home_for(harness, id)?;
    std::fs::create_dir_all(&home)
        .map_err(|e| format!("Could not create the login folder {}: {e}", home.display()))?;
    let executable =
        crate::agent::detection::resolve_spawn_binary(harness.id).ok_or_else(|| {
            format!(
                "{} is not installed or not on PATH; install it and try again",
                harness.name
            )
        })?;
    if harness == &model::MCODE {
        cancel_sign_in_for(harness, id);
        super::mcode_login::prepare_sign_in(&home, || command_for(harness, &executable, &home))?;
    }
    // Held until the new session is stored, so two starts cannot both spawn
    // and leave one `codex login` running untracked.
    let mut slot = lock();
    if let Some(mut previous) = slot.take() {
        terminate(&mut previous);
    }

    if home_for(harness, id)? != home {
        return Err(format!("{} login '{id}' has changed", harness.name));
    }
    let mut command = command_for(harness, &executable, &home);
    command
        .arg("login")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start `{} login`: {e}", harness.id))?;
    #[cfg(target_os = "windows")]
    let job = crate::process_util::JobHandle::contain(child.id());
    let output = Arc::new(Mutex::new(SignInOutput::default()));
    if let Some(stdout) = child.stdout.take() {
        watch_output(stdout, Arc::clone(&output));
    }
    if let Some(stderr) = child.stderr.take() {
        watch_output(stderr, Arc::clone(&output));
    }
    *slot = Some(SignInSession {
        harness_id: harness.id,
        login_id: id.to_string(),
        child,
        #[cfg(target_os = "windows")]
        job,
        output,
        started: Instant::now(),
        finished: None,
    });
    Ok(SignInState {
        running: true,
        url: None,
        error: None,
    })
}

pub fn cancel_sign_in_blocking(harness_id: &str, id: &str) -> Result<(), String> {
    cancel_sign_in_for(model::require_login_harness(harness_id)?, id);
    Ok(())
}

fn home_for(harness: &LoginHarness, id: &str) -> Result<PathBuf, String> {
    if id == DEFAULT_LOGIN_ID {
        return Ok(default_home(harness));
    }
    let prefs = crate::preferences::load()?;
    model::logins_for(&prefs, harness.id)
        .into_iter()
        .find(|login| login.id == id)
        .map(|login| PathBuf::from(&login.home))
        .ok_or_else(|| format!("{} login '{id}' no longer exists", harness.name))
}

fn lock() -> std::sync::MutexGuard<'static, Option<SignInSession>> {
    SIGN_IN
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn watch_output(stream: impl std::io::Read + Send + 'static, output: Arc<Mutex<SignInOutput>>) {
    std::thread::spawn(move || {
        for line in BufReader::new(stream).lines().map_while(Result::ok) {
            let mut output = output.lock().unwrap_or_else(|p| p.into_inner());
            if output.url.is_none() {
                output.url = auth_url_in(&line);
            }
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                output.last_line = Some(trimmed.to_string());
            }
        }
    });
}

pub(crate) fn auth_url_in(line: &str) -> Option<String> {
    let start = line.find("https://")?;
    let url: String = line[start..]
        .chars()
        .take_while(|c| !c.is_whitespace())
        .collect();
    let host = url["https://".len()..].split(['/', '?', ':']).next()?;
    ["openai.com", "minimax.io", "minimax.cn"]
        .iter()
        .any(|site| host == *site || host.ends_with(&format!(".{site}")))
        .then_some(url)
}

/// Advance the running session (exit, timeout) and report it.
fn poll_sign_in() -> Option<(&'static str, String, SignInState)> {
    let mut guard = lock();
    let session = guard.as_mut()?;
    if session.finished.is_none() {
        let output = session.output.lock().unwrap_or_else(|p| p.into_inner());
        let url = output.url.clone();
        let last_line = output.last_line.clone();
        drop(output);
        let finished = match session.child.try_wait() {
            Ok(Some(status)) if status.success() => Some(SignInState {
                running: false,
                url,
                error: None,
            }),
            Ok(Some(_)) => Some(SignInState {
                running: false,
                url,
                error: Some(last_line.unwrap_or_else(|| {
                    format!("`{} login` exited without signing in", session.harness_id)
                })),
            }),
            Ok(None) if session.started.elapsed() > SIGN_IN_TIMEOUT => {
                terminate(session);
                Some(SignInState {
                    running: false,
                    url,
                    error: Some("Sign-in timed out; start it again when you are ready".into()),
                })
            }
            Ok(None) => {
                return Some((
                    session.harness_id,
                    session.login_id.clone(),
                    SignInState {
                        running: true,
                        url,
                        error: None,
                    },
                ))
            }
            Err(error) => Some(SignInState {
                running: false,
                url,
                error: Some(format!(
                    "Could not check `{} login`: {error}",
                    session.harness_id
                )),
            }),
        };
        session.finished = finished;
    }
    session
        .finished
        .clone()
        .map(|state| (session.harness_id, session.login_id.clone(), state))
}

fn cancel_sign_in_for(harness: &LoginHarness, id: &str) {
    let mut guard = lock();
    if guard
        .as_ref()
        .is_some_and(|session| session.harness_id == harness.id && session.login_id == id)
    {
        if let Some(mut session) = guard.take() {
            terminate(&mut session);
        }
    }
}

fn terminate(session: &mut SignInSession) {
    #[cfg(target_os = "windows")]
    if let Some(job) = session.job.take() {
        job.terminate();
    }
    let _ = session.child.kill();
    let _ = session.child.wait();
}

#[cfg(test)]
#[path = "harness_logins_tests.rs"]
mod tests;
