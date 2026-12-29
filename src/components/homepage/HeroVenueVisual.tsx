import React from 'react'
import Image from 'next/image'
import { useTranslation } from '@/lib/i18n/useTranslation'

/**
 * HeroVenueVisual — hospitality venue composition for the homepage hero
 * (Phase A). Uses the approved reference `02-imboniserve-hospitality-venue-master.png`.
 *
 * - Venue areas (Entrance, Dining Area, Bar, Kitchen, Terrace) are embedded in the
 *   master image itself - no duplicate overlay labels (founder review R2)
 * - 5 capability callouts: Menu, Seating, Reservations, Events, Location
 * - Decorative/illustrative: not interactive; aria-hidden with labelled image.
 * - No autoplay / motion; reduced-motion safe by construction.
 * - Locale keys use t(key, fallback): locale edits are a separate approval gate.
 */

const CALLOUTS = ['Menu', 'Seating', 'Reservations', 'Events', 'Location']

export function HeroVenueVisual() {
  const { t } = useTranslation()
  return (
    <div className="relative rounded-3xl overflow-hidden border border-white/15 shadow-2xl shadow-black/40 bg-imboni-blue">
      <picture>
        <source srcSet="/imgs/home/venue-master.webp" type="image/webp" />
        <Image
          src="/imgs/02-imboniserve-hospitality-venue-master.png"
          alt="A connected hospitality venue — entrance, dining, bar, kitchen and terrace working as one interactive experience"
          width={1672}
          height={941}
          priority
          loading="eager"
          fetchPriority="high"
          decoding="async"
          className="w-full h-full object-cover"
        />
      </picture>

      {/* Capability callouts */}
      <div className="absolute inset-x-3 bottom-3 flex flex-wrap justify-center gap-1.5" aria-hidden>
        {CALLOUTS.map((c) => (
          <span
            key={c}
            className="rounded-full bg-navy/80 border border-white/20 text-white px-3 py-1 text-[11px] font-medium backdrop-blur-sm"
          >
            {t(`homepage.hero.callouts.${c.toLowerCase()}`, c)}
          </span>
        ))}
      </div>
    </div>
  )
}