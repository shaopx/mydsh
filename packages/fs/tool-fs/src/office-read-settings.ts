/** Host preference shared by all preset-scoped read tools. */
import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

declare module '@deepseek-ai/cordis' {
  interface Context {
    officeReadSettings: OfficeReadSettings
  }
}

/** Live opt-in and source byte limit for extracting document text. */
export default class OfficeReadSettings extends Service {
  static Config = z.object({
    enabled: z.boolean().default(false).volatile(),
    maxInputBytes: z.natural().min(1).default(32 * 1024 * 1024),
  })

  constructor(ctx: Context, private config: { enabled: Volatile<boolean>; maxInputBytes: number }) {
    super(ctx, 'officeReadSettings')
  }

  /** Maximum file bytes admitted this call, or undefined when extraction is disabled. */
  get byteLimit(): number | undefined {
    return this.config.enabled.get() ? this.config.maxInputBytes : undefined
  }
}
