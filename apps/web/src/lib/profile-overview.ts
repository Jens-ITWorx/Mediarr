export interface ProfileQualityDefinition {
  name: string;
  order: number;
}

export interface CustomFormatSummary {
  scoredCount: number;
  positiveCount: number;
  negativeCount: number;
  minimumScore: number;
  cutoffScore: number | null;
}

/**
 * Derives the profile's preferred target using the same ranking rules as the release engine.
 * Quality groups compare by group index; a legacy null group list uses the API's quality order.
 */
export function preferredQualityTargets(
  allowed: readonly string[],
  qualityGroups: readonly (readonly string[])[] | null,
  qualities: readonly ProfileQualityDefinition[]
): string[] {
  const allowedQualities = new Set(allowed);
  let highestRank = Number.NEGATIVE_INFINITY;
  const targets: string[] = [];

  for (const quality of qualities) {
    if (!allowedQualities.has(quality.name)) continue;

    const rank =
      qualityGroups === null
        ? quality.order
        : qualityGroups.findIndex((group) => group.includes(quality.name));
    if (!Number.isFinite(rank) || rank < 0) continue;

    if (rank > highestRank) {
      highestRank = rank;
      targets.length = 0;
      targets.push(quality.name);
    } else if (rank === highestRank) {
      targets.push(quality.name);
    }
  }

  return targets;
}

/** Summarizes configured custom-format weights without inventing usage or release-rule counts. */
export function customFormatSummary(values: {
  formatScores: Readonly<Record<string, number>>;
  minFormatScore: number;
  cutoffFormatScore: number | null;
}): CustomFormatSummary {
  let scoredCount = 0;
  let positiveCount = 0;
  let negativeCount = 0;

  for (const score of Object.values(values.formatScores)) {
    if (!Number.isFinite(score) || score === 0) continue;
    scoredCount += 1;
    if (score > 0) positiveCount += 1;
    else negativeCount += 1;
  }

  return {
    scoredCount,
    positiveCount,
    negativeCount,
    minimumScore: values.minFormatScore,
    cutoffScore: values.cutoffFormatScore,
  };
}
