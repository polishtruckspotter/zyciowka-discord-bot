const stopWords = new Set([
  "aby", "albo", "ale", "bez", "bo", "byc", "być", "dla", "do", "gdy", "i", "ich",
  "jak", "jako", "jest", "mam", "moje", "moim", "na", "nad", "nie", "oraz", "po",
  "pod", "przez", "sie", "tak", "tego", "to", "w", "we", "z", "za", "ze",
]);

function normalizeAnswer(answer) {
  return answer
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("pl-PL");
}

function getAnswerTokens(answer) {
  return normalizeAnswer(answer).match(/[\p{L}\p{N}]{3,}/gu) ?? [];
}

function getRecruitmentStyleIndicator(answers) {
  const normalizedAnswers = answers.map((answer) => normalizeAnswer(answer.trim()));
  const signals = [];
  let score = 0;

  const explicitAiPhrases = [
    "jako model jezykowy",
    "jako sztuczna inteligencja",
    "jako ai",
    "jestem modelem jezykowym",
    "jestem sztuczna inteligencja",
  ];
  const explicitAiMatches = explicitAiPhrases.filter((phrase) =>
    normalizedAnswers.some((answer) => answer.includes(phrase)),
  );
  if (explicitAiMatches.length) {
    score += 60;
    signals.push("odpowiedź zawiera jawne odniesienie do bycia AI");
  }

  const templatePhrases = [
    "warto zauwazyc",
    "nalezy podkreslic",
    "nalezy pamietac",
    "w dzisiejszych czasach",
    "podsumowujac",
    "w zwiazku z powyzszym",
    "kluczowe jest",
    "co wiecej",
    "ponadto",
    "nalezy miec na uwadze",
    "w obecnych czasach",
    "przede wszystkim nalezy",
    "istotne jest, aby",
    "niezwykle wazne jest",
    "warto rowniez wspomniec",
  ];
  const answersWithTemplatePhrases = normalizedAnswers.filter((answer) =>
    templatePhrases.some((phrase) => answer.includes(phrase)),
  ).length;
  if (answersWithTemplatePhrases >= 3) {
    score += Math.min(answersWithTemplatePhrases * 5, 20);
    signals.push(`powtarzające się formalne, szablonowe zwroty w ${answersWithTemplatePhrases} odpowiedziach`);
  }

  const substantiveAnswers = answers
    .map((answer) => getAnswerTokens(answer))
    .filter((tokens) => tokens.length >= 10);
  const openingCounts = new Map();
  for (const tokens of substantiveAnswers) {
    const opening = tokens.slice(0, 5).join(" ");
    openingCounts.set(opening, (openingCounts.get(opening) ?? 0) + 1);
  }
  const repeatedOpenings = [...openingCounts.values()].filter((count) => count >= 2).length;
  if (repeatedOpenings) {
    score += Math.min(repeatedOpenings * 12, 24);
    signals.push("kilka dłuższych odpowiedzi zaczyna się w podobny sposób");
  }

  const contentSets = substantiveAnswers.map((tokens) =>
    new Set(tokens.filter((token) => !stopWords.has(token))),
  );
  let nearDuplicateAnswers = false;
  for (let first = 0; first < contentSets.length && !nearDuplicateAnswers; first += 1) {
    for (let second = first + 1; second < contentSets.length; second += 1) {
      const firstWords = contentSets[first];
      const secondWords = contentSets[second];
      const smallerSize = Math.min(firstWords.size, secondWords.size);
      if (smallerSize < 8) continue;
      const sharedWords = [...firstWords].filter((word) => secondWords.has(word)).length;
      const unionSize = firstWords.size + secondWords.size - sharedWords;
      if (unionSize && sharedWords / unionSize >= 0.72) {
        nearDuplicateAnswers = true;
        break;
      }
    }
  }
  if (nearDuplicateAnswers) {
    score += 24;
    signals.push("dwie odpowiedzi zawierają bardzo podobną treść");
  }

  return { score: Math.min(score, 100), signals };
}

module.exports = { getRecruitmentStyleIndicator };
