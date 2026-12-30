/**
 * CRN-20: the slim successor of the old persona-greeting engine. The
 * preset/trait system is gone — personality lives in ONE editable prompt
 * (Settings → Personalization) — but Alan's editable boot line stays:
 * the salutation + name prefix is fixed, everything after it comes from
 * the `bootGreeting` setting when set, with a small default line otherwise.
 */

export type GreetLang = 'en' | 'hi'

/**
 * A time-of-day greeting for the boot sequence and welcome toast, in the
 * user's conversation language.
 */
export function bootGreeting(
  settings: { bootGreeting?: string } | null | undefined,
  opts: { name: string; hour: number; lang: GreetLang }
): string {
  const override = (settings?.bootGreeting ?? '').trim()
  const flavour =
    override || (opts.lang === 'hi' ? 'मैं ऑनलाइन और तैयार हूँ।' : "I'm online and ready.")

  if (opts.lang === 'hi') {
    const name = opts.name ? ` ${opts.name}` : ''
    const part =
      opts.hour < 5 ? 'शुभ रात्रि' : opts.hour < 12 ? 'सुप्रभात' : opts.hour < 18 ? 'नमस्कार' : 'शुभ संध्या'
    return `${part}${name}. ${flavour}`
  }

  const name = opts.name ? `,${opts.name}` : ''
  const part =
    opts.hour < 5 ? 'Late night' : opts.hour < 12 ? 'Good morning' : opts.hour < 18 ? 'Good afternoon' : 'Good evening'
  return `${part}${name}. ${flavour}`
}