// Native installers/tests are reviewed application code, not credential holders
// or writers to the runner's cross-step command channels.
export function sourceProcessEnvironment(env) {
  const result = { ...env };
  for (const name of Object.keys(result)) {
    if (/(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY)/i.test(name)
      || ['GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_OUTPUT', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY', 'BASH_ENV', 'ENV'].includes(name)) delete result[name];
  }
  return result;
}
