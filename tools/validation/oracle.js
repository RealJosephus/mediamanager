import { recordOracle } from './oracle.ts';
export { compileOracle, recordOracle, requiredValidationServices } from './oracle.ts';

if (import.meta.main) {
  const [project, output, ...args] = process.argv.slice(2);
  if (!project || !output) throw new Error('Usage: node tools/validation/oracle.js PROJECT NEW_OUTPUT_DIRECTORY [ORACLE_ARGUMENTS; {output} expands to the new directory]');
  recordOracle({ project, output, args }).then(record => console.log(JSON.stringify({ passed: record.passed, output, sourceFilesSha256: record.sourceFilesSha256 })))
    .catch(error => { console.error(error.message); process.exitCode = 2; });
}
