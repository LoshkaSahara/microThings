// A case owns its own window. Never convert a failure into a successful job.
export async function runCases(cases, execute, report) {
  const results = [];
  for (const item of cases) {
    const result = {name:item.name, status:'passed'};
    try { await execute(item); }
    catch (error) {
      result.status = 'failed';
      result.message = String(error).slice(0, 1000);
    }
    results.push(result);
    await report(results);
  }
  return results.length && results.every(r => r.status === 'passed') ? 0 : 1;
}
