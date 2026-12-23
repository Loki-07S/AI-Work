function wordSet(s) {
  return new Set(
    String(s ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3)
  );
}

export function textMatches(a, b) {
  const wa = wordSet(a);
  const wb = wordSet(b);
  if (wa.size === 0 || wb.size === 0) return false;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  const union = new Set([...wa, ...wb]).size;
  return union > 0 && inter / union >= 0.45;
}

/**
 * Score predicted decisions against hand-labelled expected decisions for one session.
 */
export function scoreSession(session, predicted) {
  const validIds = new Set((session.events ?? []).map((e) => e.id));
  const expected = session.expected_decisions ?? [];
  const matchedExpected = new Set();

  let truePositives = 0;
  let faithfulCount = 0;
  let validCitationCount = 0;
  let verificationMatches = 0;
  let verificationChecks = 0;

  for (const pred of predicted) {
    const hasValidCitations =
      Array.isArray(pred.sourceEventIds) &&
      pred.sourceEventIds.length > 0 &&
      pred.sourceEventIds.every((id) => validIds.has(id));
    if (hasValidCitations) validCitationCount++;
    const isSupported = pred.verdict ? pred.verdict !== "unsupported" : true;
    if (hasValidCitations && isSupported) {
      faithfulCount++;
    }

    const idx = expected.findIndex(
      (exp, i) =>
        !matchedExpected.has(i) &&
        (exp.kind ?? "decision") === (pred.kind ?? "decision") &&
        textMatches(exp.text, pred.text)
    );
    if (idx >= 0) {
      matchedExpected.add(idx);
      truePositives++;
      const exp = expected[idx];
      if (exp.expected_verdict && pred.verdict) {
        verificationChecks++;
        if (exp.expected_verdict === pred.verdict) verificationMatches++;
      }
    }
  }

  const falsePositives = Math.max(0, predicted.length - truePositives);

  return {
    predictedCount: predicted.length,
    expectedCount: expected.length,
    truePositives,
    falsePositives,
    faithfulCount,
    validCitationCount,
    verificationMatches,
    verificationChecks,
  };
}

export function scoreDataset(sessionResults) {
  let totalPredicted = 0;
  let totalExpected = 0;
  let totalTp = 0;
  let totalFp = 0;
  let totalFaithful = 0;
  let totalValidCitations = 0;
  let totalVerifMatches = 0;
  let totalVerifChecks = 0;

  for (const r of sessionResults) {
    totalPredicted += r.predictedCount;
    totalExpected += r.expectedCount;
    totalTp += r.truePositives;
    totalFp += r.falsePositives ?? Math.max(0, r.predictedCount - r.truePositives);
    totalFaithful += r.faithfulCount;
    totalValidCitations += r.validCitationCount ?? r.faithfulCount;
    totalVerifMatches += r.verificationMatches ?? 0;
    totalVerifChecks += r.verificationChecks ?? 0;
  }

  const precision = totalPredicted > 0 ? totalTp / totalPredicted : 1;
  const recall = totalExpected > 0 ? totalTp / totalExpected : 1;
  const faithfulness = totalPredicted > 0 ? totalFaithful / totalPredicted : 1;
  const citationValidity = totalPredicted > 0 ? totalValidCitations / totalPredicted : 1;
  const falsePositiveRate = totalPredicted > 0 ? totalFp / totalPredicted : 0;
  const verificationAccuracy = totalVerifChecks > 0 ? totalVerifMatches / totalVerifChecks : 1;

  return {
    sessions: sessionResults.length,
    totalPredicted,
    totalExpected,
    truePositives: totalTp,
    falsePositives: totalFp,
    precision,
    faithfulness,
    recall,
    citationValidity,
    falsePositiveRate,
    verificationAccuracy,
  };
}
