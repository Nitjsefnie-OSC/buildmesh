use super::*;
use crate::models::CommentState;

const FILE: &str = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n";

fn found(content: &str, line: usize, after: &str) -> Option<usize> {
    let anchor = LineAnchor::at(content, line, line).unwrap();
    anchor.find(after).map(|(start, _)| start)
}

#[test]
fn a_comment_follows_its_line_and_never_a_rewritten_one() {
    for (what, now, expected) in [
        ("nothing", FILE.to_string(), Some(5)),
        ("a line far above", format!("zero\n{FILE}"), Some(6)),
        (
            "the line right above",
            FILE.replace("four", "4\n4b"),
            Some(6),
        ),
        ("the line right below", FILE.replace("six", "6"), Some(5)),
        ("line endings", FILE.replace('\n', "\r\n"), Some(5)),
        ("the line itself", FILE.replace("five", "5"), None),
        (
            "both neighbours",
            FILE.replace("four", "4").replace("six", "6"),
            None,
        ),
        ("everything", String::new(), None),
    ] {
        assert_eq!(found(FILE, 5, &now), expected, "{what}");
    }
}

#[test]
fn a_repeated_line_needs_the_code_on_both_sides() {
    let file = "fn a() {\n    x();\n}\n\nfn b() {\n    y();\n}\n";
    assert_eq!(found(file, 7, file), Some(7));
    assert_eq!(found(file, 7, &format!("use z;\n{file}")), Some(8));
    assert_eq!(found(file, 7, "fn a() {\n    x();\n}\n"), None);
}

#[test]
fn two_equal_places_are_no_place() {
    let block = "a\nb\nc\nmarked\nd\ne\nf\n";
    let twice = format!("{block}{block}");
    assert_eq!(found(&twice, 11, &twice), Some(11));
    assert_eq!(found(&twice, 11, &format!("{twice}end\n")), None);
}

#[test]
fn the_ends_of_the_file_count_as_context() {
    assert_eq!(found("only\n", 1, "only\nmore\n"), Some(1));
    assert_eq!(found("only\n", 1, "first\nonly\nmore\n"), None);
    assert_eq!(LineAnchor::at("only\n", 2, 2), None);
    assert_eq!(LineAnchor::at("only\n", 0, 1), None);
}

fn comment(path: &str, quote: &[&str], body: &str, location: &str) -> DiffComment {
    DiffComment {
        id: 1,
        path: path.into(),
        side: CommentSide::New,
        start_line: 1,
        end_line: 1,
        quote: quote.iter().map(|line| line.to_string()).collect(),
        body: body.into(),
        state: CommentState::Draft,
        placement: CommentPlacement::Found,
        location: location.into(),
    }
}

#[test]
fn the_prompt_has_the_format_every_harness_can_read() {
    let first = comment(
        "src/lib/example.ts",
        &[
            "const user = users.find(u => u.id === id);",
            "return user.name;",
        ],
        "This throws when the user is missing. Return null instead.",
        &location(CommentSide::New, (42, 43), false, CommentPlacement::Found),
    );
    let second = comment(
        "src/lib/example.ts",
        &["logger.warn(message);"],
        "Keep this warning.\n",
        &location(CommentSide::Old, (60, 60), true, CommentPlacement::Found),
    );
    assert_eq!(
        review_prompt("", &[first, second]),
        "Review of your changes: 2 comments.\n\n\
         1. src/lib/example.ts, lines 42-43 (new version)\n   \
            > const user = users.find(u => u.id === id);\n   \
            > return user.name;\n   \
            This throws when the user is missing. Return null instead.\n\n\
         2. src/lib/example.ts, line 60 (removed line)\n   \
            > logger.warn(message);\n   \
            Keep this warning."
    );
}

#[test]
fn a_quoted_line_cannot_leave_the_paste() {
    let hostile = comment(
        "a\n\u{1b}b.ts",
        &["x\u{1b}[201~\ry\u{9b}"],
        "see\n\nthis",
        "line 1",
    );
    assert_eq!(
        review_prompt(" Overall fine. ", &[hostile]),
        "Review of your changes: 1 comment.\n\nOverall fine.\n\n\
         1. a??b.ts, line 1\n   > x[201~y\n   see\n\n   this"
    );
}
