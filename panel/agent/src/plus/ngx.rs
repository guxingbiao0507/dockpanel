//! A small brace-aware reader for nginx configuration text.
//!
//! It does not validate nginx syntax: `nginx -t` does that. It only finds where
//! blocks and simple directives start and end, so the plus layer can switch a
//! template block off or put its own lines in the right place without guessing
//! with regular expressions.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Block,
    Stmt,
}

#[derive(Debug, Clone)]
pub struct Node {
    pub kind: Kind,
    /// Directive name followed by its arguments, quotes removed.
    pub words: Vec<String>,
    /// Byte offset of the first word.
    pub start: usize,
    /// Byte offset of the closing `}` (block) or `;` (statement).
    pub end: usize,
    pub depth: usize,
    pub parent: Option<usize>,
}

impl Node {
    pub fn name(&self) -> &str {
        self.words.first().map(String::as_str).unwrap_or("")
    }
    pub fn arg(&self, i: usize) -> &str {
        self.words.get(i + 1).map(String::as_str).unwrap_or("")
    }
}

/// Read `text` into a flat list of nodes, in source order.
///
/// Fails only on unbalanced braces or an unterminated quote, which is all the
/// plus layer needs to know before it hands a snippet to nginx.
pub fn scan(text: &str) -> Result<Vec<Node>, String> {
    let b = text.as_bytes();
    let mut nodes: Vec<Node> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut first: Option<usize> = None;
    let mut i = 0usize;

    while i < b.len() {
        match b[i] {
            b' ' | b'\t' | b'\r' | b'\n' => i += 1,
            b'#' => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b';' => {
                if let Some(s) = first.take() {
                    nodes.push(Node {
                        kind: Kind::Stmt,
                        words: std::mem::take(&mut words),
                        start: s,
                        end: i,
                        depth: stack.len(),
                        parent: stack.last().copied(),
                    });
                }
                words.clear();
                i += 1;
            }
            b'{' => {
                let s = first.take().unwrap_or(i);
                let idx = nodes.len();
                nodes.push(Node {
                    kind: Kind::Block,
                    words: std::mem::take(&mut words),
                    start: s,
                    end: usize::MAX,
                    depth: stack.len(),
                    parent: stack.last().copied(),
                });
                stack.push(idx);
                i += 1;
            }
            b'}' => {
                let Some(idx) = stack.pop() else {
                    return Err(format!("unexpected '}}' at line {}", line_no(text, i)));
                };
                nodes[idx].end = i;
                words.clear();
                first = None;
                i += 1;
            }
            q @ (b'"' | b'\'') => {
                let s = i;
                i += 1;
                let mut w: Vec<u8> = Vec::new();
                let mut closed = false;
                while i < b.len() {
                    if b[i] == b'\\' && i + 1 < b.len() {
                        w.push(b[i]);
                        w.push(b[i + 1]);
                        i += 2;
                        continue;
                    }
                    if b[i] == q {
                        closed = true;
                        i += 1;
                        break;
                    }
                    w.push(b[i]);
                    i += 1;
                }
                if !closed {
                    return Err(format!("unterminated quote starting at line {}", line_no(text, s)));
                }
                first.get_or_insert(s);
                words.push(String::from_utf8_lossy(&w).into_owned());
            }
            _ => {
                let s = i;
                while i < b.len() {
                    let c = b[i];
                    if c == b'\\' && i + 1 < b.len() {
                        i += 2;
                        continue;
                    }
                    // `${name}` is part of the word, as in nginx's own tokenizer.
                    if c == b'$' && i + 1 < b.len() && b[i + 1] == b'{' {
                        i += 2;
                        while i < b.len() && b[i] != b'}' {
                            i += 1;
                        }
                        i = (i + 1).min(b.len());
                        continue;
                    }
                    if matches!(c, b' ' | b'\t' | b'\r' | b'\n' | b';' | b'{' | b'}') {
                        break;
                    }
                    i += 1;
                }
                first.get_or_insert(s);
                words.push(text[s..i].to_string());
            }
        }
    }
    if let Some(idx) = stack.pop() {
        return Err(format!(
            "'{}' opened at line {} is never closed",
            nodes[idx].name(),
            line_no(text, nodes[idx].start)
        ));
    }
    Ok(nodes)
}

pub fn line_no(text: &str, pos: usize) -> usize {
    text.as_bytes()[..pos.min(text.len())].iter().filter(|c| **c == b'\n').count() + 1
}

/// Offset of the first byte of the line that holds `pos`.
pub fn line_start(text: &str, pos: usize) -> usize {
    text[..pos.min(text.len())].rfind('\n').map(|p| p + 1).unwrap_or(0)
}

/// Offset just past the newline that ends the line holding `pos`.
pub fn line_end(text: &str, pos: usize) -> usize {
    let pos = pos.min(text.len());
    text[pos..].find('\n').map(|p| pos + p + 1).unwrap_or(text.len())
}

/// `(modifier, path)` of a `location` block header, e.g. `("~", "\\.php$")`.
pub fn location_key(words: &[String]) -> Option<(String, String)> {
    if words.first().map(String::as_str) != Some("location") {
        return None;
    }
    match words.len() {
        2 => {
            let a = words[1].as_str();
            for m in ["^~", "~*", "=", "~"] {
                if let Some(rest) = a.strip_prefix(m) {
                    if !rest.is_empty() {
                        return Some((m.to_string(), rest.to_string()));
                    }
                }
            }
            Some((String::new(), a.to_string()))
        }
        3 => Some((words[1].clone(), words[2].clone())),
        _ => None,
    }
}

/// Direct children of `parent` (or the top level when `None`).
pub fn children(nodes: &[Node], parent: Option<usize>) -> Vec<usize> {
    nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| n.parent == parent)
        .map(|(i, _)| i)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_blocks_statements_and_nesting() {
        let t = "map $a $b {\n  default 0;\n}\nserver {\n  listen 80;\n  location ~ \\.php$ {\n    fastcgi_pass unix:/x.sock;\n  }\n  location / { try_files $uri =404; }\n}\n";
        let n = scan(t).unwrap();
        let top = children(&n, None);
        assert_eq!(top.len(), 2);
        assert_eq!(n[top[1]].name(), "server");
        let kids = children(&n, Some(top[1]));
        assert_eq!(kids.len(), 3);
        assert_eq!(location_key(&n[kids[1]].words), Some(("~".into(), "\\.php$".into())));
        assert_eq!(location_key(&n[kids[2]].words), Some(("".into(), "/".into())));
        assert_eq!(&t[n[kids[1]].start..n[kids[1]].start + 8], "location");
        assert_eq!(t.as_bytes()[n[kids[1]].end], b'}');
    }

    #[test]
    fn quotes_comments_and_variables_do_not_confuse_it() {
        let t = "# a { comment\nserver {\n  if ($http_user_agent ~* \"a{2}b;\") { return 403; }\n  rewrite ^/x/(.*)$ /y/${1}z last; # tail }\n  location =/exact { return 200 'ok}'; }\n}\n";
        let n = scan(t).unwrap();
        let top = children(&n, None);
        assert_eq!(top.len(), 1);
        let kids = children(&n, Some(top[0]));
        assert_eq!(kids.len(), 3);
        assert_eq!(n[kids[0]].name(), "if");
        assert_eq!(n[kids[1]].words, vec!["rewrite", "^/x/(.*)$", "/y/${1}z", "last"]);
        assert_eq!(location_key(&n[kids[2]].words), Some(("=".into(), "/exact".into())));
    }

    #[test]
    fn unbalanced_text_is_refused() {
        assert!(scan("server {\n listen 80;\n").is_err());
        assert!(scan("listen 80;\n}\n").is_err());
        assert!(scan("return 200 \"oops;\n").is_err());
    }

    #[test]
    fn line_helpers() {
        let t = "a\n  bcd;\nxyz";
        assert_eq!(line_start(t, 5), 2);
        assert_eq!(line_end(t, 5), 9);
        assert_eq!(line_end(t, 10), t.len());
        assert_eq!(line_no(t, 5), 2);
    }
}
