const CONTEXT_CHARS: usize = 24;
pub const TEXT_LAYOUT: &[char] = &['\n', '\r', '\t'];
pub fn reject(what: &str, text: &str, allowed: &[char]) -> Result<(), String> {
    let Some((at, found)) = text
        .char_indices()
        .find(|(_, c)| c.is_control() && !allowed.contains(c))
    else {
        return Ok(());
    };
    let problem = if matches!(found, '\n' | '\r') {
        "must be a single line; it contains"
    } else {
        "contains"
    };
    let likely = match found {
        '\x07' => r" (what an unescaped \a becomes)",
        '\x08' => r" (what an unescaped \b becomes)",
        '\t' => r" (what an unescaped \t becomes)",
        '\n' => r" (what an unescaped \n becomes)",
        '\x0b' => r" (what an unescaped \v becomes)",
        '\x0c' => r" (what an unescaped \f becomes)",
        '\r' => r" (what an unescaped \r becomes)",
        _ => "",
    };
    Err(format!(
        "{what} {problem} the control character U+{:04X}{likely} in \"{}\". \
         If this is a Windows path, a backslash was read as an escape sequence: \
         write each one as \\\\ in JSON or code, or use forward slashes",
        found as u32,
        excerpt(text, at)
    ))
}

fn excerpt(text: &str, at: usize) -> String {
    let before = text[..at].chars().count();
    text.chars()
        .skip(before.saturating_sub(CONTEXT_CHARS))
        .take(before.min(CONTEXT_CHARS) + 1 + CONTEXT_CHARS)
        .map(|c| {
            if c.is_control() {
                format!("<U+{:04X}>", c as u32)
            } else {
                c.to_string()
            }
        })
        .collect()
}

#[cfg(test)]
#[path = "control_chars_tests.rs"]
mod tests;
