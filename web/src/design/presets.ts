/**
 * Named levels for the numbers a beginner has to pick, each with a rough
 * real-world example. Rules of thumb for learning, not benchmarks: real
 * systems vary a lot, and ArchSim models one region at a time.
 */
export interface Preset {
  label: string
  value: number
  example: string
}

export const TRAFFIC: Preset[] = [
  { label: 'Light', value: 10, example: 'a small internal tool' },
  { label: 'Moderate', value: 100, example: 'a growing app' },
  { label: 'Heavy', value: 500, example: 'a popular site, in one region' },
  { label: 'Very heavy', value: 1000, example: "a big product's busiest feature, in one region" },
]

export const GIVE_UP: Preset[] = [
  { label: 'Impatient', value: 1, example: 'a game or a search box' },
  { label: 'Normal', value: 3, example: 'most web pages' },
  { label: 'Patient', value: 10, example: 'a checkout or an upload' },
]

export const AT_ONCE: Preset[] = [
  { label: 'Small', value: 10, example: 'one small server, or a small database connection pool' },
  { label: 'Medium', value: 25, example: 'a few servers, or a typical connection pool' },
  { label: 'Large', value: 100, example: 'a fleet of servers' },
  { label: 'Huge', value: 400, example: 'a big fleet' },
]

export const TAKES: Preset[] = [
  { label: 'Very fast', value: 0.001, example: 'looking something up in memory, like a cache' },
  { label: 'Fast', value: 0.005, example: 'simple work on a server' },
  { label: 'Typical', value: 0.02, example: 'a database query' },
  { label: 'Slow', value: 0.1, example: "a complex query, or calling another company's API" },
  { label: 'Very slow', value: 1, example: 'heavy work, like resizing an image' },
]

export const HIT_RATIO: Preset[] = [
  { label: 'Sometimes', value: 0.5, example: 'lots of different things asked for' },
  { label: 'Usually', value: 0.8, example: 'a typical cache' },
  { label: 'Almost always', value: 0.95, example: 'a few popular things asked for over and over' },
]

export const SPIKE: Preset[] = [
  { label: 'Busy moment', value: 2, example: 'twice the usual traffic' },
  { label: 'Goes viral', value: 3, example: 'three times the usual traffic' },
  { label: 'Flash sale', value: 5, example: 'five times the usual traffic' },
]
