import * as React from "react"

export function useIsMobile() {
  // Leave two useful Block columns in portrait and Split View on iPad.
  const breakpoint = document.documentElement.dataset.deviceIdiom === "pad" ? 960 : 768
  const [isMobile, setIsMobile] = React.useState(() => window.innerWidth < breakpoint)

  React.useEffect(() => {
    const mql = window.matchMedia(`(width < ${breakpoint}px)`)
    const onChange = () => setIsMobile(window.innerWidth < breakpoint)
    mql.addEventListener("change", onChange)
    onChange()
    return () => mql.removeEventListener("change", onChange)
  }, [breakpoint])

  return isMobile
}
