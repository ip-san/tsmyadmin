import type { Dialect } from '@tsmyadmin/shared'
import { type ScriptEnd, statementSteps } from '../sql/split.ts'

/** How a script ends, as the splitter says once it has read all of it. */
export function scriptEnd(input: string, dialect: Dialect): ScriptEnd {
  const steps = statementSteps(input, dialect)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}
