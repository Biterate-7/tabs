"use client"

import { createContext, useContext } from "react"

/**
 * True while the view is kept mounted but hidden under a page pushed over it
 * (Context Activity), so it comes back exactly as it was left. A covered view
 * must not act on keys or drops meant for the page on screen: its window
 * listeners check this.
 */
const ViewCoveredContext = createContext(false)

export const ViewCoveredProvider = ViewCoveredContext.Provider

export function useViewCovered(): boolean {
  return useContext(ViewCoveredContext)
}
