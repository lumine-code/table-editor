"use strict";

const { escapedLength } = require("./record-budget");
const { RECORD_UNITS, checkLength } = require("./text-budget");
const DELIMITER_CANDIDATES = [",", ";", "\t", "|"];

function chooseDelimiter(records) {
  let winner = ",";
  let best = 0;
  for (const [index, delimiter] of DELIMITER_CANDIDATES.entries()) {
    const frequency = new Map();
    for (const counts of records) {
      const columns = counts[index];
      if (columns) frequency.set(columns, (frequency.get(columns) || 0) + 1);
    }
    const [columns, matches] = [...frequency].sort(
      (a, b) => b[1] - a[1] || b[0] - a[0],
    )[0] || [0, 0];
    const score = columns * matches ** 2;
    if (score > best) {
      best = score;
      winner = delimiter;
    }
  }
  return winner;
}

// Count logical records without retaining the text. Extend the initial sample
// only until the first record ends, including any split quote pair or CRLF.
function delimiterSample({
  delimiter,
  recordDelimiter,
  quote,
  escape,
  commentPrefix = "",
}) {
  const tokens = [
    escape + quote,
    quote,
    commentPrefix,
    recordDelimiter || "\r\n",
  ];
  const lookahead = Math.max(...tokens.map((s) => s.length));
  const records = [];
  let counts = DELIMITER_CANDIDATES.map(() => 0);
  let quoted = false,
    comment = false,
    content = false;
  let carry = "",
    scanned = 0,
    firstEnding;
  const checkFirst = (length) =>
    checkLength(
      scanned + length,
      RECORD_UNITS,
      "Delimited record (8 Mi UTF-16)",
    );
  return (chunk, final) => {
    if (delimiter && recordDelimiter) return { delimiter, recordDelimiter };
    const text = carry + chunk;
    let index = 0;
    for (; index < text.length && records.length < 25; index++) {
      if (!final && index + lookahead > text.length) {
        const suffix = text.slice(index);
        if (
          tokens.some((s) => suffix.length < s.length && s.startsWith(suffix))
        )
          break;
      }
      const ch = text[index];
      const escaped = quoted && escapedLength(text, index, escape, quote);
      if (escaped) {
        index += escaped - 1;
        continue;
      }
      if (!comment && ch === quote[0] && text.startsWith(quote, index)) {
        quoted = !quoted;
        content = true;
        index += quote.length - 1;
        continue;
      }
      if (quoted) continue;
      const ends = recordDelimiter
        ? text.startsWith(recordDelimiter, index)
        : ch === "\r" || ch === "\n";
      if (ends) {
        const ending =
          recordDelimiter ||
          (ch === "\r" && text[index + 1] === "\n" ? "\r\n" : ch);
        if (!firstEnding) {
          checkFirst(index);
          firstEnding = ending;
          if (delimiter) return { delimiter, recordDelimiter: ending };
        }
        if (content) records.push(counts);
        counts = DELIMITER_CANDIDATES.map(() => 0);
        content = comment = false;
        index += ending.length - 1;
        continue;
      }
      if (comment) continue;
      if (commentPrefix && text.startsWith(commentPrefix, index)) {
        comment = true;
        index += commentPrefix.length - 1;
        continue;
      }
      if (!delimiter) {
        const field = DELIMITER_CANDIDATES.indexOf(ch);
        if (field >= 0) counts[field]++;
        if (!content && ch.trim()) content = true;
      }
    }
    if (!firstEnding) {
      checkFirst(index);
      if (!final) {
        scanned += index;
        carry = text.slice(index);
        return null;
      }
    }
    if (content && (final || !records.length)) records.push(counts);
    return {
      delimiter: delimiter || chooseDelimiter(records),
      recordDelimiter:
        firstEnding ||
        recordDelimiter ||
        (process.platform === "win32" ? "\r\n" : "\n"),
    };
  };
}

module.exports = delimiterSample;
