import { PLAIN_LEXER, type Dialect } from "./dialect.js";

export const sqliteDialect: Dialect = {
  name: "sqlite",
  paramStyle: "?",
  lexer: { ...PLAIN_LEXER, backtickIdentifiers: true, bracketIdentifiers: true },
  readKeywords: ["select", "with", "explain", "values"],
  txControl: ["begin", "commit", "end", "rollback", "savepoint", "release"],
  // ATTACH opens other files; VACUUM INTO writes a new one even from a read-only database.
  blockedStatements: ["attach", "detach", "vacuum"],
  blockedPhrases: [],
  readOnlyBlocked: [],
  blockedWords: [],
  blockedFunctions: ["load_extension", "readfile", "writefile", "edit", "fts3_tokenizer"],
  blockedRelations: [],
};
