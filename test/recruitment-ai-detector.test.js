const assert = require("node:assert/strict");
const test = require("node:test");
const { getRecruitmentStyleIndicator } = require("../src/recruitment-ai-detector");

test("flags repeated generic phrasing and near-duplicate application answers", () => {
  const answers = [
    "Warto zauważyć, że dobra administracja powinna zawsze pomagać wszystkim graczom i pilnować zasad serwera.",
    "Warto zauważyć, że dobra administracja powinna zawsze pomagać wszystkim graczom i pilnować zasad serwera.",
    "Podsumowując, dobra administracja powinna zawsze pomagać wszystkim graczom i pilnować zasad serwera.",
  ];

  const result = getRecruitmentStyleIndicator(answers);

  assert.ok(result.score >= 40);
  assert.ok(result.signals.some((signal) => signal.includes("szablonowe zwroty")));
  assert.ok(result.signals.some((signal) => signal.includes("podobną treść")));
});

test("does not treat polished wording or answer length alone as evidence", () => {
  const answers = [
    "Będę pomagać graczom na serwerze i pilnować zasad podczas wieczornych zmian.",
    "Najczęściej jestem dostępny po szkole, zwykle w godzinach popołudniowych.",
    "W sporze najpierw sprawdzę kontekst, a później spokojnie wysłucham obu stron.",
    "Jeśli znajomy złamie zasady, zgłoszę to innemu członkowi administracji.",
  ];

  assert.deepEqual(getRecruitmentStyleIndicator(answers), { score: 0, signals: [] });
});
