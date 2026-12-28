// Bun loads the repository's .env before tests run. The real values must never reach a test.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("OUTLINE")) delete process.env[key];
}
