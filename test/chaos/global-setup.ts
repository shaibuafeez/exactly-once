import type { TestProject } from 'vitest/node';
import { startValidator } from '../../chaos/validator.js';

declare module 'vitest' {
  export interface ProvidedContext { validatorUrl: string }
}

export default async function setup(project: TestProject) {
  const validator = await startValidator();
  project.provide('validatorUrl', validator.url);
  return () => validator.stop();
}
