//! Exact Windows UIA handling for Chromium's browser-owned debugging consent.

use std::time::{Duration, Instant};

use superuse_core::browser::{
    BrowserConsentOutcome, BrowserConsentRequest, BrowserRefusal, BrowserRefusalCode,
};
use windows::core::Interface;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Accessibility::{
    IUIAutomationElement, IUIAutomationInvokePattern, UIA_InvokePatternId,
};
use windows::Win32::UI::Input::KeyboardAndMouse::GetDoubleClickTime;
use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

use crate::uia::UiaNode;

const CHROMIUM_DIALOG_BUTTON_CLASS: &str = "MdTextButton";

#[derive(Clone, Debug, PartialEq, Eq)]
struct ConsentButtonCandidate {
    element_ptr: usize,
    rect: (i32, i32, i32, i32),
    has_keyboard_focus: bool,
}

fn refusal(code: BrowserRefusalCode, message: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, message)
}

fn release_nodes(nodes: &[UiaNode]) {
    for node in nodes.iter().filter(|node| node.element_ptr != 0) {
        unsafe { drop(IUIAutomationElement::from_raw(node.element_ptr as *mut _)) };
    }
}

// Own references before crossing the blocking-task boundary, including cancellation.
struct ConsentNodes(Vec<UiaNode>);

impl Drop for ConsentNodes {
    fn drop(&mut self) {
        release_nodes(&self.0);
    }
}

fn is_in_web_content(nodes: &[UiaNode], node: &UiaNode) -> bool {
    let mut parent = node.parent_element_index;
    for _ in 0..nodes.len() {
        let Some(parent_index) = parent else {
            return false;
        };
        let Some(parent_node) = nodes
            .iter()
            .find(|candidate| candidate.element_index == Some(parent_index))
        else {
            return false;
        };
        if parent_node.control_type.eq_ignore_ascii_case("Document") {
            return true;
        }
        parent = parent_node.parent_element_index;
    }
    true
}

fn is_trusted_prompt_node(nodes: &[UiaNode], node: &UiaNode) -> bool {
    !node.in_web_content
        && !node.control_type.eq_ignore_ascii_case("Document")
        && !is_in_web_content(nodes, node)
}

fn node_name(node: &UiaNode) -> Option<&str> {
    node.name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
}

fn subtree_end(nodes: &[UiaNode], root_index: usize) -> usize {
    let root_depth = nodes[root_index].depth;
    nodes
        .iter()
        .enumerate()
        .skip(root_index + 1)
        .find(|(_, node)| node.depth <= root_depth)
        .map_or(nodes.len(), |(index, _)| index)
}

fn has_matching_pane_ancestor(nodes: &[UiaNode], window_index: usize, name: &str) -> bool {
    let mut descendant_depth = nodes[window_index].depth;
    for ancestor in nodes[..window_index].iter().rev() {
        if ancestor.depth >= descendant_depth {
            continue;
        }
        descendant_depth = ancestor.depth;
        if is_trusted_prompt_node(nodes, ancestor)
            && ancestor.control_type == "Pane"
            && node_name(ancestor) == Some(name)
        {
            return true;
        }
    }
    false
}

/// Bind a pane-rooted native prompt to its own title.
///
/// Chromium has exposed this modal with several UIA topologies: Edge 152 put
/// one title label directly under the pane and another deeper in the dialog
/// body, while Chrome and Edge 153 expose only the dialog-body title label
/// below the prompt pane. The stable binding is that a trusted native `Text`
/// inside the pane repeats the pane's own accessible name and that the pane
/// does not wrap another native window (which would be the Window-rooted
/// topology or an unrelated surface).
fn has_pane_rooted_title_binding(nodes: &[UiaNode], pane_index: usize, name: &str) -> bool {
    let end = subtree_end(nodes, pane_index);
    let descendants = &nodes[(pane_index + 1)..end];
    let has_title = descendants.iter().any(|node| {
        is_trusted_prompt_node(nodes, node)
            && node.control_type == "Text"
            && node_name(node) == Some(name)
    });
    let has_nested_window = descendants
        .iter()
        .any(|node| is_trusted_prompt_node(nodes, node) && node.control_type == "Window");
    has_title && !has_nested_window
}

/// Which window's accessibility tree a read walked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TreeRoot {
    /// A browser window. An open prompt is a pane two or more levels below its root, beside the
    /// tab strip and the page.
    BrowserWindow,
    /// A consent dialog's own top-level window. The prompt pane is the root.
    Dialog,
}

fn native_prompt_surfaces(nodes: &[UiaNode], tree: TreeRoot) -> Vec<(usize, usize)> {
    nodes
        .iter()
        .enumerate()
        .filter_map(|(root_index, root)| {
            if !is_trusted_prompt_node(nodes, root) {
                return None;
            }
            let name = node_name(root)?;
            let end = subtree_end(nodes, root_index);
            // A browser window's own root and its direct children are never a prompt. A dialog's
            // root is the prompt itself.
            let pane_may_be_prompt = match tree {
                TreeRoot::BrowserWindow => root.depth > 1,
                TreeRoot::Dialog => root.depth == 0,
            };
            match root.control_type.as_str() {
                "Window" if root.depth > 0 => {
                    if !has_matching_pane_ancestor(nodes, root_index, name) {
                        return None;
                    }
                    nodes[(root_index + 1)..end]
                        .iter()
                        .any(|node| {
                            is_trusted_prompt_node(nodes, node)
                                && node.control_type == "Text"
                                && node_name(node) == Some(name)
                        })
                        .then_some((root_index, end))
                }
                "Pane" if pane_may_be_prompt => {
                    has_pane_rooted_title_binding(nodes, root_index, name)
                        .then_some((root_index, end))
                }
                _ => None,
            }
        })
        .collect()
}

fn native_prompt_surface_present(nodes: &[UiaNode], tree: TreeRoot) -> bool {
    !native_prompt_surfaces(nodes, tree).is_empty()
}

fn native_button_properties(element_ptr: usize) -> Result<(String, bool), BrowserRefusal> {
    let element = unsafe { IUIAutomationElement::from_raw(element_ptr as *mut _) };
    let properties = unsafe {
        element.CurrentClassName().and_then(|class_name| {
            element
                .CurrentHasKeyboardFocus()
                .map(|focused| (class_name.to_string(), focused.as_bool()))
        })
    };
    std::mem::forget(element);
    properties.map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            format!("could not prove a native Chromium consent button: {error}"),
        )
    })
}

fn edge_gap(first: (i32, i32, i32, i32), second: (i32, i32, i32, i32)) -> Option<i64> {
    let (first_left, first_top, first_right, first_bottom) = first;
    let (second_left, second_top, second_right, second_bottom) = second;
    let same_row = first_top == second_top && first_bottom == second_bottom;
    if !same_row {
        return None;
    }
    if first_right <= second_left {
        Some(i64::from(second_left) - i64::from(first_right))
    } else if second_right <= first_left {
        Some(i64::from(first_left) - i64::from(second_right))
    } else {
        None
    }
}

fn select_language_independent_actions(
    candidates: &[ConsentButtonCandidate],
) -> Result<(usize, usize), BrowserRefusal> {
    // Chromium builds this modal from one separated extra action plus the
    // standard OK/Cancel pair. Accessible names are localized, and the whole
    // footer mirrors for RTL locales, but adjacency and separation are stable.
    // Cancel focus is additional contradiction evidence when the browser is
    // active; an inactive browser legitimately reports no focused button.
    if candidates.len() != 3 {
        return Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the native Chromium consent prompt did not expose exactly three distinct dialog buttons",
        ));
    }
    let focused_indices = candidates
        .iter()
        .enumerate()
        .filter(|(_, candidate)| candidate.has_keyboard_focus)
        .map(|(index, _)| index)
        .collect::<Vec<_>>();
    if focused_indices.len() > 1 {
        return Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the native Chromium consent prompt exposed multiple focused dialog buttons",
        ));
    }

    let mut pairwise_gaps = Vec::new();
    for first in 0..candidates.len() {
        for second in (first + 1)..candidates.len() {
            if let Some(gap) = edge_gap(candidates[first].rect, candidates[second].rect) {
                pairwise_gaps.push((gap, first, second));
            }
        }
    }
    pairwise_gaps.sort_by_key(|(gap, _, _)| *gap);
    let [(standard_gap, first_standard, second_standard), (extra_gap, _, _), _] =
        pairwise_gaps.as_slice()
    else {
        return Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the native Chromium consent buttons did not form one exact non-overlapping dialog row",
        ));
    };
    let first_width = i64::from(candidates[*first_standard].rect.2)
        - i64::from(candidates[*first_standard].rect.0);
    let second_width = i64::from(candidates[*second_standard].rect.2)
        - i64::from(candidates[*second_standard].rect.0);
    if *standard_gap >= *extra_gap
        || *standard_gap > first_width.max(second_width)
        || *extra_gap < standard_gap.saturating_mul(2)
    {
        return Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the native Chromium consent prompt had no uniquely separated standard button pair",
        ));
    }

    let extra_index = (0..candidates.len())
        .find(|index| index != first_standard && index != second_standard)
        .expect("three candidates and a two-button pair");
    let first_to_extra = edge_gap(
        candidates[*first_standard].rect,
        candidates[extra_index].rect,
    );
    let second_to_extra = edge_gap(
        candidates[*second_standard].rect,
        candidates[extra_index].rect,
    );
    let allow_index = match (first_to_extra, second_to_extra) {
        (Some(first_gap), Some(second_gap)) if first_gap < second_gap => *first_standard,
        (Some(first_gap), Some(second_gap)) if second_gap < first_gap => *second_standard,
        _ => {
            return Err(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the native Chromium consent prompt had no unique standard button adjacent to the extra action",
            ));
        }
    };
    let cancel_index = if allow_index == *first_standard {
        *second_standard
    } else {
        *first_standard
    };
    if focused_indices
        .first()
        .is_some_and(|focused| *focused != cancel_index)
    {
        return Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the native Chromium consent prompt focus contradicted the structural cancel button",
        ));
    }
    Ok((
        candidates[allow_index].element_ptr,
        candidates[cancel_index].element_ptr,
    ))
}

/// The Allow and Cancel buttons of the one consent prompt in a browser window's tree.
fn exact_consent_actions_with<F>(
    nodes: &[UiaNode],
    properties: F,
) -> Result<Option<(usize, usize)>, BrowserRefusal>
where
    F: FnMut(usize) -> Result<(String, bool), BrowserRefusal>,
{
    consent_actions(nodes, TreeRoot::BrowserWindow, properties)
}

/// The Allow and Cancel buttons of the one consent prompt in `nodes`, a tree rooted as `tree`
/// says. `None` without a prompt; a refusal when a prompt is there but its buttons can't be told
/// apart, or when there are several.
fn consent_actions<F>(
    nodes: &[UiaNode],
    tree: TreeRoot,
    mut properties: F,
) -> Result<Option<(usize, usize)>, BrowserRefusal>
where
    F: FnMut(usize) -> Result<(String, bool), BrowserRefusal>,
{
    let surfaces = native_prompt_surfaces(nodes, tree);
    if surfaces.is_empty() {
        return Ok(None);
    }
    let mut matches = Vec::new();
    for (start, end) in surfaces {
        let mut candidates = Vec::new();
        for node in nodes[(start + 1)..end].iter().filter(|node| {
            is_trusted_prompt_node(nodes, node)
                && node.control_type == "Button"
                && node.actions.iter().any(|action| action == "invoke")
                && node.element_ptr != 0
                && node.rect.is_some()
        }) {
            let (class_name, has_keyboard_focus) = properties(node.element_ptr)?;
            if class_name != CHROMIUM_DIALOG_BUTTON_CLASS {
                continue;
            }
            let rect = node.rect.expect("filtered above");
            if rect.0 >= rect.2 || rect.1 >= rect.3 {
                continue;
            }
            if candidates
                .iter()
                .any(|candidate: &ConsentButtonCandidate| candidate.rect == rect)
            {
                continue;
            }
            candidates.push(ConsentButtonCandidate {
                element_ptr: node.element_ptr,
                rect,
                has_keyboard_focus,
            });
        }
        matches.push(select_language_independent_actions(&candidates)?);
    }
    match matches.as_slice() {
        [element] => Ok(Some(*element)),
        _ => Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "multiple bound native Chromium consent prompts exposed structural allow actions",
        )),
    }
}

#[cfg(test)]
fn exact_allow_button_with<F>(
    nodes: &[UiaNode],
    properties: F,
) -> Result<Option<usize>, BrowserRefusal>
where
    F: FnMut(usize) -> Result<(String, bool), BrowserRefusal>,
{
    Ok(exact_consent_actions_with(nodes, properties)?.map(|actions| actions.0))
}

fn exact_cancel_button(nodes: &[UiaNode]) -> Result<Option<usize>, BrowserRefusal> {
    Ok(exact_consent_actions_with(nodes, native_button_properties)?.map(|actions| actions.1))
}

unsafe fn invoke(element_ptr: usize) -> Result<(), BrowserRefusal> {
    let element = IUIAutomationElement::from_raw(element_ptr as *mut _);
    let result = element
        .GetCurrentPattern(UIA_InvokePatternId)
        .and_then(|pattern| pattern.cast::<IUIAutomationInvokePattern>())
        .and_then(|pattern| pattern.Invoke());
    std::mem::forget(element);
    result.map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            format!("the exact browser consent action failed: {error}"),
        )
    })
}

fn prove_window_owner(hwnd: u64, pid: u32) -> Result<(), BrowserRefusal> {
    let mut owner = 0u32;
    unsafe { GetWindowThreadProcessId(HWND(hwnd as *mut _), Some(&mut owner)) };
    if owner != pid {
        return Err(refusal(
            BrowserRefusalCode::BrowserBindingStale,
            "the approved browser window changed ownership before consent",
        ));
    }
    Ok(())
}

pub fn dismiss(pid: u32, hwnd: u64) -> Result<bool, BrowserRefusal> {
    prove_window_owner(hwnd, pid)?;
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut dismissed = false;
    loop {
        prove_window_owner(hwnd, pid)?;
        let tree = crate::uia::walk_tree(hwnd, None);
        let prompt_present = native_prompt_surface_present(&tree.nodes, TreeRoot::BrowserWindow);
        if !prompt_present {
            release_nodes(&tree.nodes);
            return Ok(dismissed);
        }
        let cancel = exact_cancel_button(&tree.nodes);
        let invoked = match cancel {
            Ok(Some(element)) => unsafe { invoke(element) },
            Ok(None) => Err(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the exact remote-debugging consent prompt exposed no structural cancel action",
            )),
            Err(error) => Err(error),
        };
        release_nodes(&tree.nodes);
        invoked?;
        dismissed = true;
        if Instant::now() >= deadline {
            return Err(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the remote-debugging consent prompt remained after its exact cancel action",
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// How often an attach looks for its prompt. A look with no dialog open only lists windows.
const PROMPT_POLL: Duration = Duration::from_millis(25);
/// How long an attach looks for its prompt. Shorter than the caller's own bound on this handler,
/// so a miss reports what the last read saw.
const PROMPT_DEADLINE: Duration = Duration::from_millis(3500);
/// A prompt that closed without this handler's action was answered by a person. If they allowed
/// it, the connection completes within milliseconds and the caller stops waiting on this handler.
const ANSWERED_ELSEWHERE_GRACE: Duration = Duration::from_millis(300);
/// Slack on top of the press guard, for the time a press takes to reach the browser.
const PRESS_GUARD_SLACK: Duration = Duration::from_millis(50);
/// Allow presses per prompt. The first can land inside the guard; the rest are spare.
const MAX_PRESSES: u32 = 3;

/// How long after one Allow press the next may follow. Chromium ignores a press on a dialog
/// button that comes within the system double-click time of the dialog showing, or of the press
/// before it: its guard against a click meant for whatever the dialog covered. It gives no sign
/// that it ignored one, so only the prompt closing proves a press worked. Edge's prompt has no
/// such guard and takes the first press.
fn press_guard() -> Duration {
    Duration::from_millis(u64::from(unsafe { GetDoubleClickTime() })) + PRESS_GUARD_SLACK
}

/// Visible top-level windows of browser process `pid` that another of its windows owns. Chromium
/// shows a modal such as the consent prompt as one of these, owned by the browser window its user
/// activated last. That is not always the window an attach names, and it can be minimized, covered
/// or on another virtual desktop, so the prompt is looked for here and not in one window's tree.
fn owned_dialogs(pid: u32) -> Vec<u64> {
    use windows::Win32::Foundation::{BOOL, LPARAM, TRUE};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindow, IsWindowVisible, GW_OWNER,
    };
    struct Search {
        pid: u32,
        found: Vec<u64>,
    }
    unsafe extern "system" fn visit(window: HWND, data: LPARAM) -> BOOL {
        let search = &mut *(data.0 as *mut Search);
        let mut window_pid = 0u32;
        GetWindowThreadProcessId(window, Some(&mut window_pid));
        if window_pid != search.pid || !IsWindowVisible(window).as_bool() {
            return TRUE;
        }
        if let Ok(owner) = GetWindow(window, GW_OWNER) {
            let mut owner_pid = 0u32;
            GetWindowThreadProcessId(owner, Some(&mut owner_pid));
            if owner_pid == search.pid {
                search.found.push(window.0 as usize as u64);
            }
        }
        TRUE
    }
    let mut search = Search {
        pid,
        found: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(visit), LPARAM(&mut search as *mut Search as isize));
    }
    search.found
}

/// The accessibility tree of each dialog browser process `pid` shows, with the dialog's window.
/// A dialog's own tree is a dozen nodes whatever page the browser has open.
fn read_dialogs(pid: u32) -> Vec<(u64, ConsentNodes)> {
    owned_dialogs(pid)
        .into_iter()
        .map(|dialog| (dialog, ConsentNodes(crate::uia::walk_tree(dialog, None).nodes)))
        .collect()
}

/// Close every consent prompt browser process `pid` shows, on any of its windows, which Chromium
/// treats as Cancel, and wait (bounded) for them to go. A prompt outlives the connection that
/// raised it, and from then on only a person could close it, while it makes the next attach's
/// prompt ambiguous. `hwnd` is the approved browser window. Returns how many it closed.
pub fn deny_open_prompts(pid: u32, hwnd: u64) -> usize {
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{IsWindow, PostMessageW, WM_CLOSE};

    if prove_window_owner(hwnd, pid).is_err() {
        return 0;
    }
    let prompts: Vec<HWND> = read_dialogs(pid)
        .into_iter()
        .filter(|(_, tree)| native_prompt_surface_present(&tree.0, TreeRoot::Dialog))
        .map(|(dialog, _)| HWND(dialog as usize as *mut _))
        .collect();
    unsafe {
        for window in &prompts {
            let _ = PostMessageW(*window, WM_CLOSE, WPARAM(0), LPARAM(0));
        }
        // Closing a prompt activates the browser window; callers restore the foreground after.
        let deadline = Instant::now() + Duration::from_secs(1);
        while prompts.iter().any(|window| IsWindow(*window).as_bool()) && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    prompts.len()
}

/// The prompt this handler matched and pressed Allow on. A press moves the keyboard focus onto
/// Allow, which a fresh match would read as a contradiction, so a later press uses the button this
/// one matched. `_tree` keeps that button's element alive.
struct PressedPrompt {
    dialog: u64,
    allow: usize,
    at: Instant,
    presses: u32,
    _tree: ConsentNodes,
}

/// Answer the consent prompt the browser shows for the connection the caller is opening. Looks at
/// every dialog of the browser process until one reads as the prompt, then invokes its Allow
/// button through UI Automation, which needs neither the cursor nor the foreground. It presses as
/// soon as the prompt reads, and again once the browser's press guard has passed if the prompt is
/// still open. Accepted means the prompt's window closed after a press, not that a press was sent.
pub async fn handle(
    request: BrowserConsentRequest,
) -> Result<BrowserConsentOutcome, BrowserRefusal> {
    let pid = u32::try_from(request.pid).map_err(|_| {
        refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the approved browser pid is outside the Windows process-id range",
        )
    })?;
    prove_window_owner(request.window_id, pid)?;
    let started = Instant::now();
    let mut deadline = started + PROMPT_DEADLINE;
    // Windows that have read as a prompt. A prompt is gone when its window is, not when one read
    // of it comes back empty.
    let mut seen: Vec<u64> = Vec::new();
    let mut pressed: Option<PressedPrompt> = None;
    let mut last_error = None;
    loop {
        prove_window_owner(request.window_id, pid)?;
        if let Some(prompt) = pressed.as_mut() {
            if !owned_dialogs(pid).contains(&prompt.dialog) {
                tracing::debug!(
                    target: "browser.consent",
                    presses = prompt.presses,
                    after_ms = started.elapsed().as_millis() as u64,
                    "the prompt closed after a press"
                );
                return Ok(BrowserConsentOutcome::Accepted);
            }
            if prompt.at.elapsed() >= press_guard() && prompt.presses < MAX_PRESSES {
                unsafe { invoke(prompt.allow) }?;
                prompt.at = Instant::now();
                prompt.presses += 1;
                // Long enough to see this press close the prompt.
                deadline = deadline.max(prompt.at + press_guard());
            }
            if Instant::now() >= deadline {
                return Err(refusal(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    "the remote-debugging consent prompt stayed open after its exact allow action",
                ));
            }
            tokio::time::sleep(PROMPT_POLL).await;
            continue;
        }

        let mut dialogs = tokio::task::spawn_blocking(move || read_dialogs(pid))
            .await
            .map_err(|error| {
                refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("could not inspect the browser consent UI: {error}"),
                )
            })?;
        let prompts: Vec<usize> = (0..dialogs.len())
            .filter(|index| native_prompt_surface_present(&dialogs[*index].1 .0, TreeRoot::Dialog))
            .collect();
        for index in &prompts {
            if !seen.contains(&dialogs[*index].0) {
                seen.push(dialogs[*index].0);
            }
        }
        let answered_elsewhere =
            !seen.is_empty() && !dialogs.iter().any(|(dialog, _)| seen.contains(dialog));
        // A read taken while Chromium is still building the prompt can contradict itself; read
        // again. Allow is only ever matched on a single read whose layout and focus agree.
        let allow = match prompts.as_slice() {
            [] => Ok(None),
            [index] => {
                consent_actions(&dialogs[*index].1 .0, TreeRoot::Dialog, native_button_properties)
                    .map(|actions| actions.map(|(allow, _cancel)| (*index, allow)))
            }
            _ => Err(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the browser shows more than one remote-debugging consent prompt, and they cannot be told apart",
            )),
        };
        match allow {
            Ok(Some((index, allow))) => {
                let (dialog, tree) = dialogs.swap_remove(index);
                request.action.perform(|| unsafe { invoke(allow) })?;
                let at = Instant::now();
                tracing::debug!(
                    target: "browser.consent",
                    after_ms = at.duration_since(started).as_millis() as u64,
                    "pressed allow"
                );
                // Long enough for this press to close the prompt, or for one more after the guard.
                deadline = deadline.max(at + press_guard() * 2);
                pressed = Some(PressedPrompt {
                    dialog,
                    allow,
                    at,
                    presses: 1,
                    _tree: tree,
                });
                continue;
            }
            Ok(None) => {}
            Err(error) => {
                tracing::debug!(target: "browser.consent", reason = %error.message, "prompt read refused");
                last_error = Some(error);
            }
        }
        drop(dialogs);
        if answered_elsewhere {
            tokio::time::sleep(ANSWERED_ELSEWHERE_GRACE).await;
            return Err(refusal(
                BrowserRefusalCode::BrowserConsentRevoked,
                "the person dismissed the browser consent prompt",
            ));
        }
        if Instant::now() >= deadline {
            return Err(last_error.unwrap_or_else(|| {
                refusal(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    format!(
                        "no exact Chromium remote-debugging consent prompt appeared for reconnect attempt {}",
                        request.attempt
                    ),
                )
            }));
        }
        tokio::time::sleep(PROMPT_POLL).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(control_type: &str, name: &str, actions: &[&str]) -> UiaNode {
        UiaNode {
            element_index: None,
            control_type: control_type.to_owned(),
            name: Some(name.to_owned()),
            value: None,
            automation_id: None,
            help_text: None,
            actions: actions.iter().map(|value| (*value).to_owned()).collect(),
            enabled: None,
            selected: None,
            element_ptr: 0,
            center_x: 0,
            center_y: 0,
            rect: None,
            msaa_role: None,
            depth: 0,
            parent_element_index: None,
            in_web_content: false,
        }
    }

    fn dialog_node(control_type: &str, name: &str, depth: usize) -> UiaNode {
        let mut node = node(control_type, name, &[]);
        node.depth = depth;
        node
    }

    fn button(name: &str, element_ptr: usize, rect: (i32, i32, i32, i32)) -> UiaNode {
        let mut node = node("Button", name, &["invoke"]);
        node.element_index = Some(element_ptr);
        node.element_ptr = element_ptr;
        node.rect = Some(rect);
        node.depth = 8;
        node
    }

    fn prompt(title: &str, labels: [&str; 3]) -> Vec<UiaNode> {
        vec![
            dialog_node("Pane", title, 2),
            dialog_node("Window", title, 3),
            dialog_node("Text", title, 7),
            button(labels[0], 11, (-6066, 343, -5886, 399)),
            button(labels[1], 12, (-5657, 343, -5560, 399)),
            button(labels[2], 13, (-5549, 343, -5452, 399)),
        ]
    }

    fn pane_rooted_prompt(title: &str, labels: [&str; 3]) -> Vec<UiaNode> {
        vec![
            dialog_node("Pane", title, 2),
            dialog_node("Text", title, 3),
            dialog_node("Text", title, 7),
            dialog_node("Text", "opaque explanatory surface", 10),
            button(labels[0], 11, (282, 293, 419, 325)),
            button(labels[1], 12, (574, 293, 629, 325)),
            button(labels[2], 13, (637, 293, 698, 325)),
        ]
    }

    /// Chrome 153.0.8010.53 and Edge 153.0.4234.48 on hosted Windows (#4121):
    /// the prompt pane holds only the nested dialog-body title label.
    fn chromium_153_prompt(title: &str, labels: [&str; 3]) -> Vec<UiaNode> {
        vec![
            dialog_node("Pane", title, 2),
            dialog_node("Text", title, 7),
            dialog_node("Text", "opaque explanatory surface", 10),
            dialog_node("Text", "opaque developer warning", 10),
            button(labels[0], 11, (286, 307, 429, 345)),
            button(labels[1], 12, (544, 307, 615, 345)),
            button(labels[2], 13, (623, 307, 694, 345)),
        ]
    }

    fn properties(element_ptr: usize) -> Result<(String, bool), BrowserRefusal> {
        Ok((CHROMIUM_DIALOG_BUTTON_CLASS.to_owned(), element_ptr == 13))
    }

    #[tokio::test]
    async fn cancelled_scan_releases_late_blocking_result() {
        use std::ffi::c_void;
        use windows::core::{IUnknown_Vtbl, GUID, HRESULT};

        // Only IUnknown::Release is used, as in the existing snapshot ownership tests.
        #[repr(C)]
        struct OwnedReference {
            vtable: *const IUnknown_Vtbl,
            released: Option<tokio::sync::oneshot::Sender<()>>,
        }
        unsafe extern "system" fn query(
            _: *mut c_void,
            _: *const GUID,
            _: *mut *mut c_void,
        ) -> HRESULT {
            HRESULT(0x8000_4002u32 as i32)
        }
        unsafe extern "system" fn retain(_: *mut c_void) -> u32 {
            2
        }
        unsafe extern "system" fn release(this: *mut c_void) -> u32 {
            let mut owned = unsafe { Box::from_raw(this as *mut OwnedReference) };
            let _ = owned.released.take().unwrap().send(());
            0
        }
        static VTABLE: IUnknown_Vtbl = IUnknown_Vtbl {
            QueryInterface: query,
            AddRef: retain,
            Release: release,
        };
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let (finish_tx, finish_rx) = std::sync::mpsc::channel();
        let (dropped_tx, dropped_rx) = tokio::sync::oneshot::channel();
        let scan = tokio::task::spawn_blocking(move || {
            let ptr = Box::into_raw(Box::new(OwnedReference {
                vtable: &VTABLE,
                released: Some(dropped_tx),
            }));
            let mut element = node("Button", "Allow", &["Invoke"]);
            element.element_ptr = ptr as usize;
            let owned = ConsentNodes(vec![element]);
            ready_tx.send(()).unwrap();
            finish_rx.recv().unwrap();
            owned
        });
        ready_rx.await.unwrap();
        drop(scan);
        finish_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), dropped_rx)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn matcher_is_language_independent_across_localized_native_dialogs() {
        for (title, labels) in [
            (
                "リモート デバッグを許可しますか？",
                ["設定でオフ", "許可", "キャンセル"],
            ),
            (
                "Remote-Debugging zulassen?",
                ["In Einstellungen deaktivieren", "Zulassen", "Abbrechen"],
            ),
            (
                "Autoriser le débogage à distance ?",
                ["Désactiver", "Autoriser", "Annuler"],
            ),
            (
                "هل تريد السماح بتصحيح الأخطاء عن بُعد؟",
                ["تعطيل", "سماح", "إلغاء"],
            ),
        ] {
            assert_eq!(
                exact_allow_button_with(&prompt(title, labels), properties).unwrap(),
                Some(12)
            );
        }
    }

    #[test]
    fn cancel_matcher_selects_the_structural_default_action() {
        let nodes = prompt(
            "Allow remote debugging?",
            ["Turn off in settings", "Allow", "Cancel"],
        );
        assert_eq!(
            exact_consent_actions_with(&nodes, properties).unwrap(),
            Some((12, 13))
        );
    }

    #[test]
    fn matcher_supports_pane_rooted_native_edge_prompt() {
        assert_eq!(
            exact_allow_button_with(
                &pane_rooted_prompt(
                    "¿Permitir la depuración remota?",
                    ["Desactivar", "Permitir", "Cancelar"],
                ),
                properties,
            )
            .unwrap(),
            Some(12)
        );
    }

    #[test]
    fn matcher_supports_chromium_153_pane_rooted_prompt() {
        let nodes = chromium_153_prompt(
            "Allow remote debugging?",
            ["Turn off in settings", "Allow", "Cancel"],
        );
        assert_eq!(
            exact_consent_actions_with(&nodes, properties).unwrap(),
            Some((12, 13))
        );
        assert_eq!(
            exact_allow_button_with(
                &chromium_153_prompt(
                    "Remote-Debugging zulassen?",
                    ["In Einstellungen deaktivieren", "Zulassen", "Abbrechen"],
                ),
                properties,
            )
            .unwrap(),
            Some(12)
        );
    }

    #[test]
    fn pane_rooted_prompt_requires_a_title_binding_and_no_nested_window() {
        let mut one_title_left = pane_rooted_prompt("opaque title", ["A", "B", "C"]);
        one_title_left[1].name = Some("different direct title".to_owned());
        assert_eq!(
            exact_allow_button_with(&one_title_left, properties).unwrap(),
            Some(12)
        );

        let mut no_title = pane_rooted_prompt("opaque title", ["A", "B", "C"]);
        no_title[1].name = Some("different direct title".to_owned());
        no_title[2].name = Some("different nested title".to_owned());
        assert_eq!(
            exact_allow_button_with(&no_title, properties).unwrap(),
            None
        );

        let mut untitled_153 = chromium_153_prompt("opaque title", ["A", "B", "C"]);
        untitled_153[1].name = Some("different title".to_owned());
        assert_eq!(
            exact_allow_button_with(&untitled_153, properties).unwrap(),
            None
        );

        let mut web_title = chromium_153_prompt("opaque title", ["A", "B", "C"]);
        web_title[1].in_web_content = true;
        assert_eq!(
            exact_allow_button_with(&web_title, properties).unwrap(),
            None
        );

        let mut nested_window = pane_rooted_prompt("opaque title", ["A", "B", "C"]);
        nested_window.insert(2, dialog_node("Window", "unrelated native window", 3));
        assert_eq!(
            exact_allow_button_with(&nested_window, properties).unwrap(),
            None
        );

        let mut browser_root = pane_rooted_prompt("opaque title", ["A", "B", "C"]);
        browser_root[0].depth = 1;
        assert_eq!(
            exact_allow_button_with(&browser_root, properties).unwrap(),
            None
        );
    }

    /// A prompt as its own window's tree reads: the prompt pane is the root.
    fn rooted_at_dialog(mut nodes: Vec<UiaNode>) -> Vec<UiaNode> {
        let lift = nodes[0].depth;
        for node in &mut nodes {
            node.depth -= lift.min(node.depth);
        }
        nodes
    }

    fn dialog_allow_button(nodes: &[UiaNode]) -> Result<Option<usize>, BrowserRefusal> {
        Ok(consent_actions(nodes, TreeRoot::Dialog, properties)?.map(|actions| actions.0))
    }

    #[test]
    fn dialog_tree_matches_the_pane_rooted_prompt_at_its_root() {
        // Edge 159: the dialog window's root is the prompt pane, with the title label under it.
        let nodes = rooted_at_dialog(pane_rooted_prompt(
            "Allow remote debugging?",
            ["Turn off in settings", "Allow", "Cancel"],
        ));
        assert_eq!(nodes[0].depth, 0);
        assert_eq!(dialog_allow_button(&nodes).unwrap(), Some(12));
        assert_eq!(
            dialog_allow_button(&rooted_at_dialog(chromium_153_prompt("opaque", ["A", "B", "C"])))
                .unwrap(),
            Some(12)
        );
    }

    #[test]
    fn dialog_tree_matches_the_window_rooted_prompt_once() {
        // Helium 158: the root pane wraps a native window of the same name. Only the window rule
        // may match, or one prompt would read as two.
        let nodes = rooted_at_dialog(prompt(
            "Allow remote debugging?",
            ["Turn off in settings", "Allow", "Cancel"],
        ));
        assert_eq!(native_prompt_surfaces(&nodes, TreeRoot::Dialog).len(), 1);
        assert_eq!(dialog_allow_button(&nodes).unwrap(), Some(12));
    }

    #[test]
    fn a_root_pane_is_a_prompt_only_in_a_dialog_tree() {
        let nodes = rooted_at_dialog(pane_rooted_prompt("opaque title", ["A", "B", "C"]));
        assert_eq!(exact_allow_button_with(&nodes, properties).unwrap(), None);
        assert!(!native_prompt_surface_present(&nodes, TreeRoot::BrowserWindow));
        assert!(native_prompt_surface_present(&nodes, TreeRoot::Dialog));
    }

    #[test]
    fn dialog_tree_refuses_other_browser_dialogs() {
        // No label repeats the root's name: some other three-button dialog.
        let mut untitled = rooted_at_dialog(pane_rooted_prompt("opaque title", ["A", "B", "C"]));
        untitled[1].name = Some("different direct title".to_owned());
        untitled[2].name = Some("different nested title".to_owned());
        assert_eq!(dialog_allow_button(&untitled).unwrap(), None);

        // The root pane wraps another native window.
        let mut nested_window = rooted_at_dialog(pane_rooted_prompt("opaque title", ["A", "B", "C"]));
        nested_window.insert(2, dialog_node("Window", "unrelated native window", 1));
        assert_eq!(dialog_allow_button(&nested_window).unwrap(), None);

        // The title label is page content.
        let mut web_title = rooted_at_dialog(chromium_153_prompt("opaque title", ["A", "B", "C"]));
        web_title[1].in_web_content = true;
        assert_eq!(dialog_allow_button(&web_title).unwrap(), None);

        // Two buttons, as in a page's own confirm() dialog.
        let mut two_buttons = rooted_at_dialog(pane_rooted_prompt("opaque title", ["A", "B", "C"]));
        two_buttons.pop();
        assert_eq!(
            dialog_allow_button(&two_buttons).unwrap_err().code,
            BrowserRefusalCode::BrowserWrongTargetRefused
        );
    }

    #[test]
    fn matcher_refuses_multiple_pane_rooted_native_prompts() {
        let mut nodes = pane_rooted_prompt("first opaque title", ["A", "B", "C"]);
        nodes.extend(pane_rooted_prompt("second opaque title", ["D", "E", "F"]));

        assert_eq!(
            exact_allow_button_with(&nodes, properties)
                .unwrap_err()
                .code,
            BrowserRefusalCode::BrowserWrongTargetRefused
        );
    }

    #[test]
    fn matcher_treats_nonempty_unicode_names_as_opaque_data() {
        for (title, labels) in [
            ("e\u{301}", ["é", "E\u{301}", "ë"]),
            ("हिन्दी", ["ไทย", "עברית", "فارسی"]),
            ("日本語", ["한국어", "简体中文", "繁體中文"]),
            ("\u{2067}العربية\u{2069}", ["\u{2066}A\u{2069}", "👩🏽‍💻", "𐐷"]),
            ("Հայերեն", ["ქართული", "አማርኛ", "বাংলা"]),
            ("A\u{200d}B", ["無", "⠿", "✅"]),
        ] {
            assert_eq!(
                exact_allow_button_with(&prompt(title, labels), properties).unwrap(),
                Some(12)
            );
        }
    }

    #[test]
    fn matcher_refuses_when_accessible_names_cannot_bind_the_native_surface() {
        let mut nodes = prompt("placeholder", ["A", "B", "C"]);
        for node in &mut nodes {
            node.name = None;
        }

        assert_eq!(exact_allow_button_with(&nodes, properties).unwrap(), None);
    }

    #[test]
    fn matcher_deduplicates_repeated_uia_walk_rows_by_exact_geometry() {
        let mut nodes = prompt("任何语言", ["A", "B", "C"]);
        let mut duplicate = nodes[4].clone();
        duplicate.element_ptr = 99;
        nodes.push(duplicate);
        assert_eq!(
            exact_allow_button_with(&nodes, properties).unwrap(),
            Some(12)
        );
    }

    #[test]
    fn matcher_is_direction_independent_for_rtl_dialog_layouts() {
        let mut nodes = prompt(
            "هل تريد السماح بتصحيح الأخطاء عن بُعد؟",
            ["تعطيل", "سماح", "إلغاء"],
        );
        nodes[3].rect = Some((600, 343, 780, 399));
        nodes[4].rect = Some((299, 343, 396, 399));
        nodes[5].rect = Some((191, 343, 288, 399));
        assert_eq!(
            exact_allow_button_with(&nodes, properties).unwrap(),
            Some(12)
        );
    }

    #[test]
    fn matcher_does_not_require_focus_when_the_browser_is_inactive() {
        let nodes = prompt(
            "¿Permitir la depuración remota?",
            ["Desactivar", "Permitir", "Cancelar"],
        );
        assert_eq!(
            exact_allow_button_with(&nodes, |_| {
                Ok((CHROMIUM_DIALOG_BUTTON_CLASS.to_owned(), false))
            })
            .unwrap(),
            Some(12)
        );
    }

    #[test]
    fn matcher_refuses_ambiguous_focus_or_button_geometry() {
        let nodes = prompt("Qualsiasi lingua", ["A", "B", "C"]);
        assert_eq!(
            exact_allow_button_with(&nodes, |element_ptr| {
                Ok((CHROMIUM_DIALOG_BUTTON_CLASS.to_owned(), element_ptr >= 12))
            })
            .unwrap_err()
            .code,
            BrowserRefusalCode::BrowserWrongTargetRefused
        );

        let mut equidistant = nodes;
        equidistant[3].rect = Some((-5700, 343, -5560, 399));
        assert_eq!(
            exact_allow_button_with(&equidistant, properties)
                .unwrap_err()
                .code,
            BrowserRefusalCode::BrowserWrongTargetRefused
        );
    }

    #[test]
    fn matcher_ignores_a_spoofed_prompt_inside_web_content() {
        let mut nodes = prompt("Permitir depuração remota?", ["A", "B", "C"]);
        for child in &mut nodes {
            child.in_web_content = true;
        }
        assert_eq!(exact_allow_button_with(&nodes, properties).unwrap(), None);
    }

    #[test]
    fn matcher_refuses_chromium_buttons_outside_the_bound_prompt_subtree() {
        let title = "opaque consent surface";
        let nodes = vec![
            dialog_node("Pane", title, 2),
            dialog_node("Window", title, 3),
            dialog_node("Text", title, 7),
            dialog_node("Pane", "unrelated native sibling", 2),
            button("A", 11, (-6066, 343, -5886, 399)),
            button("B", 12, (-5657, 343, -5560, 399)),
            button("C", 13, (-5549, 343, -5452, 399)),
        ];

        assert_eq!(
            exact_allow_button_with(&nodes, properties)
                .unwrap_err()
                .code,
            BrowserRefusalCode::BrowserWrongTargetRefused
        );
    }

    #[test]
    fn matcher_requires_the_matching_pane_to_be_a_window_ancestor() {
        let title = "opaque consent surface";
        let nodes = vec![
            dialog_node("Pane", title, 2),
            dialog_node("Pane", "different native container", 2),
            dialog_node("Window", title, 3),
            dialog_node("Text", title, 7),
            button("A", 11, (-6066, 343, -5886, 399)),
            button("B", 12, (-5657, 343, -5560, 399)),
            button("C", 13, (-5549, 343, -5452, 399)),
        ];

        assert_eq!(exact_allow_button_with(&nodes, properties).unwrap(), None);
    }

    #[test]
    fn matcher_requires_the_native_prompt_surface_and_chromium_button_class() {
        let mut nodes = prompt("원격 디버깅을 허용하시겠습니까?", ["A", "B", "C"]);
        nodes[0].name = Some("different native pane".to_owned());
        assert_eq!(exact_allow_button_with(&nodes, properties).unwrap(), None);

        let nodes = prompt("원격 디버깅을 허용하시겠습니까?", ["A", "B", "C"]);
        assert_eq!(
            exact_allow_button_with(&nodes, |element_ptr| {
                Ok((
                    if element_ptr == 12 {
                        "RendererButton"
                    } else {
                        CHROMIUM_DIALOG_BUTTON_CLASS
                    }
                    .to_owned(),
                    element_ptr == 13,
                ))
            })
            .unwrap_err()
            .code,
            BrowserRefusalCode::BrowserWrongTargetRefused
        );
    }
}
