    /* ----------------------------------------------------
       11b. PRACTICE: "PRACTISE MY MISTAKES" + TOPIC TEST BUILDER
    ----------------------------------------------------- */
    // Answers given in practice mode: { "<email>": { "<paperId>::<qid>": { wrongAt, rightAt, wrongCount } } }
    let practiceLog = JSON.parse(localStorage.getItem('kas_practice_log')) || {};
    async function savePracticeLog() {
      localStorage.setItem('kas_practice_log', JSON.stringify(practiceLog));
      if (currentUser) {
        // Same fix as savePlannerStore: push only this student's own slice.
        await supabaseClient.from('student_progress').upsert({
          email: normalizeEmail(currentUser.email),
          practice_log: practiceLog[normalizeEmail(currentUser.email)] || {},
          updated_at: new Date().toISOString()
        });
      }
    }

    // A question keeps the same key wherever it appears (its own paper, a topic test, practice)
    function questionKey(q, paperId) {
      return q.src ? `${q.src.paperId}::${q.src.qid}` : `${paperId}::${q.id}`;
    }

    function attemptTime(a) {
      const t = parseInt(String(a.id).replace('att_', ''), 10);
      return isNaN(t) ? 0 : t;
    }

    // Latest version of a question from the catalog, so fixed answer keys are used in practice
    function findLiveQuestion(key) {
      const [paperId, qid] = key.split('::');
      const paper = testsCatalog.find(p => p.id === paperId);
      const q = paper && (paper.questions || []).find(x => String(x.id) === qid);
      return q ? { q: { ...q, src: { paperId, qid: q.id, category: paper.category } }, category: paper.category } : null;
    }

    // Everything this student has answered, with the time of their latest wrong / right / skipped answer
    function buildQuestionHistory(email) {
      const hist = {};
      const liveCache = {};
      const entry = (key, q, category) => {
        const h = hist[key] = hist[key] || { key, q, category, lastWrong: 0, lastRight: 0, lastSkip: 0, wrongCount: 0 };
        if (q) h.q = q;
        if (category) h.category = category;
        return h;
      };
      userAttempts
        // Practice-Mode attempts on a paper deliberately don't touch the mistakes bucket — you
        // saw the answer immediately after each pick there, so "fixing" it here isn't the same
        // signal as getting it right cold in a real or mistakes-practice attempt.
        .filter(a => a.userEmail === email && a.mode !== 'practice')
        .sort((a, b) => attemptTime(a) - attemptTime(b))
        .forEach(a => {
          const t = attemptTime(a);
          const cat = a.category || (testsCatalog.find(p => p.id === a.paperId) || {}).category || '';
          (a.questionsSnapshot || []).forEach((q, idx) => {
            const key = questionKey(q, a.paperId);
            const h = entry(key, q, (q.src && q.src.category) || cat);
            // judge against today's answer key, so a corrected key fixes old results too
            if (!(key in liveCache)) liveCache[key] = findLiveQuestion(key);
            const correctKey = liveCache[key] ? liveCache[key].q.correct : q.correct;
            const choice = a.userSelections ? a.userSelections[idx + 1] : null;
            if (!choice) h.lastSkip = Math.max(h.lastSkip, t);
            else if (choice === correctKey) h.lastRight = Math.max(h.lastRight, t);
            else { h.lastWrong = Math.max(h.lastWrong, t); h.wrongCount++; }
          });
        });
      Object.entries(practiceLog[email] || {}).forEach(([key, log]) => {
        const h = entry(key, null, null);
        h.lastWrong = Math.max(h.lastWrong, log.wrongAt || 0);
        h.lastRight = Math.max(h.lastRight, log.rightAt || 0);
        h.wrongCount += log.wrongCount || 0;
      });
      Object.values(hist).forEach(h => {
        const live = h.key in liveCache ? liveCache[h.key] : findLiveQuestion(h.key);
        if (live) { h.q = live.q; h.category = live.category; }
      });
      return Object.fromEntries(Object.entries(hist).filter(([, h]) => h.q));
    }

    function getMistakes(email, includeSkipped) {
      return Object.values(buildQuestionHistory(email))
        .filter(h => Math.max(h.lastWrong, includeSkipped ? h.lastSkip : 0) > h.lastRight)
        .sort((a, b) => b.wrongCount - a.wrongCount || Math.max(b.lastWrong, b.lastSkip) - Math.max(a.lastWrong, a.lastSkip));
    }

    function subjectOf(q) {
      return (q.subject || '').trim() || 'General';
    }

    // Small "asked before" badge shown alongside a question's explanation wherever a student reviews
    // it (practice mode, post-submit results, dashboard review, the downloadable answer sheet) — built
    // once here so all four call sites render it identically instead of drifting apart. Returns '' when
    // the question has no askedInYears tagged, so it's always safe to splice into a template literal.
    function askedBadgeHtml(q) {
      const years = Array.isArray(q.askedInYears) ? q.askedInYears : [];
      if (!years.length) return '';
      return `<span class="inline-block px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold" style="font-size:10px">⭐ Asked in ${escapeHtml(years.join(', '))}</span>`;
    }

    // All questions in papers this student can open
    function getQuestionBank() {
      const bank = [];
      // De-dupes questions copied via Studio's "Generate from Question Bank" tool (see
      // studioGenerateFromBank) from whatever paper(s) they were originally sampled from — those
      // copies carry a `sourceQuestionId` pointing back at the original `${paperId}::${qid}`. Without
      // this, generating a paper from the bank and publishing it would make the SAME question appear
      // twice in a student's Topic Builder for that category (once from the source paper, once from
      // the generated copy) — the duplication risk of not giving generated questions any identifier.
      // Keyed per-category, not globally: the same question is still meant to appear once under EVERY
      // category it's genuinely applicable to (see applicableCats below) — only a literal copy of a
      // question already counted for THIS category is skipped. Which copy "wins" when a question has
      // been sampled into more than one paper is arbitrary (whichever testsCatalog reaches first) —
      // they're identical content by construction, so it doesn't matter which one a student sees.
      const seenInCategory = new Set();
      testsCatalog.forEach(p => {
        if (!isTestUnlockedForUser(p.id)) return;
        // A paper can be tagged for more than one exam in Studio ("also applicable to" — p.extraCategories,
        // any number of them, not just one). Every applicable exam gets its own bank row for each question
        // so the Topic Builder's Exam filter actually surfaces the paper under all of them, not just its
        // primary category. The `key` stays the SAME across those rows (paper+question id only, no category
        // suffix) so "already answered correctly" / freshOnly history stays one shared record per question,
        // however many exams it shows up under.
        const applicableCats = [...new Set([p.category, ...(p.extraCategories || [])])];
        (p.questions || []).forEach(q => {
          // Retired (see retireQuestion / the Current Affairs review tool) — excluded from the bank
          // entirely without touching the paper it lives in, e.g. a stale current-affairs question
          // whose relevantPeriod has passed.
          if (q.retired) return;
          // Lapsed Current Affairs, pending an admin Accept/Reject decision in the Archive review
          // queue (see isCaLapsedPendingReview, js/06a_test_paper_studio.js) — excluded the same way
          // as retired, until that decision is made.
          if (isCaLapsedPendingReview(q)) return;
          const originKey = q.sourceQuestionId || `${p.id}::${q.id}`;
          applicableCats.forEach(cat => {
            const dedupeKey = `${cat}::${originKey}`;
            if (seenInCategory.has(dedupeKey)) return;
            seenInCategory.add(dedupeKey);
            bank.push({
              key: `${p.id}::${q.id}`,
              category: cat,
              subject: subjectOf(q),
              difficulty: Number.isInteger(q.difficulty) ? q.difficulty : null,
              contentType: q.contentType === 'ca' ? 'ca' : 'static',
              q: { ...q, src: { paperId: p.id, qid: q.id, category: cat } }
            });
          });
        });
      });
      return bank;
    }

    function lockedQuestionCount(category) {
      // Uses questionCount metadata rather than p.questions — locked papers' actual content should
      // never be fetched just to show this number.
      return testsCatalog.filter(p => p.category === category && !isTestUnlockedForUser(p.id))
        .reduce((n, p) => n + (p.questionCount || 0), 0);
    }

    function shuffle(arr) {
      const a = arr.slice();
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    }

    // ---- Dashboard card: Practise my mistakes ----
    function renderPracticeCenter() {
      const section = document.getElementById('dash-practice-section');
      if (!section) return;
      const student = getCurrentStudent();
      if (!student) { section.classList.add('hidden'); return; }
      const mOff = featureAccess.mistakes === 'off', bOff = featureAccess.topic_builder === 'off';
      section.classList.toggle('hidden', mOff && bOff);
      document.getElementById('mistakes-card').classList.toggle('hidden', mOff);
      document.getElementById('topic-builder-card').classList.toggle('hidden', bOff);
      section.classList.toggle('lg:grid-cols-2', !(mOff || bOff));
      // Topic Builder and "Practise my mistakes" both pool/reference questions across every paper
      // this student has unlocked, not just one — load that content once per session (no-ops
      // instantly once cached), then re-render with it if this was the call that fetched it.
      if (!bOff || !mOff) ensureUnlockedPapersLoaded().then(loadedMore => { if (loadedMore) renderPracticeCenter(); });
      renderTopicBuilder();
      if (!canUseFeature('mistakes')) {
        document.getElementById('mistakes-skip-toggle').classList.add('hidden');
        document.getElementById('mistakes-summary').innerHTML = lockedFeatureHtml('mistakes', true);
        return;
      }
      document.getElementById('mistakes-skip-toggle').classList.remove('hidden');

      const includeSkipped = document.getElementById('mistakes-include-skipped').checked;
      const mistakes = getMistakes(student.email, includeSkipped);
      const box = document.getElementById('mistakes-summary');

      if (!mistakes.length) {
        const answered = Object.keys(buildQuestionHistory(student.email)).length;
        box.innerHTML = `
          <div class="h-full flex flex-col items-center justify-center text-center py-6">
            <div class="text-3xl mb-2" aria-hidden="true">✅</div>
            <p class="font-bold text-slate-800">${answered ? 'No mistakes waiting' : 'Your mistakes will collect here'}</p>
            <p class="text-slate-500 mt-1">${answered ? 'Everything you got wrong has been fixed. Take another test to find new weak spots.' : 'Take a test or practise a topic. Any question you get wrong lands here.'}</p>
          </div>`;
      } else {
        const bySubject = {};
        mistakes.forEach(m => { const sub = subjectOf(m.q); bySubject[sub] = (bySubject[sub] || 0) + 1; });
        const repeat = mistakes.filter(m => m.wrongCount >= 2).length;
        box.innerHTML = `
          <div class="flex items-baseline gap-2">
            <span class="text-3xl font-black text-rose-600">${mistakes.length}</span>
            <span class="text-slate-600">question${mistakes.length > 1 ? 's' : ''} to fix${repeat ? `, ${repeat} missed more than once` : ''}</span>
          </div>
          <div class="flex flex-wrap gap-1.5 my-4">
            ${Object.entries(bySubject).sort((a, b) => b[1] - a[1]).map(([sub, n]) => `
              <button data-subject="${escapeHtml(sub)}" onclick="startMistakePractice(this.dataset.subject)" class="px-2.5 py-1 rounded-full border border-slate-200 hover:border-amber-500 hover:bg-amber-50 font-medium text-slate-700">
                ${escapeHtml(sub)} <b class="text-rose-600">${n}</b>
              </button>`).join('')}
          </div>
          <button onclick="startMistakePractice()" class="w-full py-2.5 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-lg">
            Practise ${mistakes.length > 20 ? 'the top 20' : `all ${mistakes.length}`}
          </button>
          <p class="text-[11px] text-slate-400 mt-2 text-center">Tap a subject to practise just that one. Most-missed questions come first.</p>`;
      }
    }

    // Accepts either a single subject name or an array of them (a grouped Weakness/Strength row
    // folds several raw subjects into one; practising it should pull from all of them, not just
    // whichever one happened to be first) -- normalized to an array once, here, so every caller
    // and every other function below can treat "one subject" as just the single-element case.
    function normalizeSubjectArg(subjectOrList) {
      if (subjectOrList == null) return null;
      const arr = Array.isArray(subjectOrList) ? subjectOrList : [subjectOrList];
      return arr.filter(Boolean);
    }

    function startMistakePractice(subjectOrList) {
      const student = getCurrentStudent();
      if (!student || !canUseFeature('mistakes')) return;
      const subjects = normalizeSubjectArg(subjectOrList);
      const includeSkipped = document.getElementById('mistakes-include-skipped').checked;
      let items = getMistakes(student.email, includeSkipped);
      if (subjects && subjects.length) items = items.filter(m => subjects.includes(subjectOf(m.q)));
      if (!items.length) return;
      startPractice({
        title: subjects && subjects.length ? `Mistakes: ${subjects.join(', ')}` : 'Practise my mistakes',
        source: 'mistakes',
        subject: subjects && subjects.length === 1 ? subjects[0] : null,
        subjects: subjects && subjects.length ? subjects : null, // lets practiseRemaining() re-apply a multi-subject filter; subject above stays single-value for existing readers
        items: items.slice(0, 20).map(m => ({ key: m.key, q: m.q }))
      });
    }

    // From the "Practise" link on a weak subject: mistakes first, otherwise a topic practice
    function practiseSubject(subjectOrList) {
      const student = getCurrentStudent();
      if (!student) return;
      const subjects = normalizeSubjectArg(subjectOrList) || [];
      if (!canUseFeature('mistakes') && !canUseFeature('topic_builder')) {
        return document.getElementById('dash-practice-section').scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      if (!canUseFeature('mistakes')) {
        const bank = getQuestionBank().filter(b => subjects.includes(b.subject));
        if (bank.length) { builderState.category = bank[0].category; builderState.subjects = new Set(subjects); renderTopicBuilder(); }
        return document.getElementById('topic-builder-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      const includeSkipped = document.getElementById('mistakes-include-skipped').checked;
      if (getMistakes(student.email, includeSkipped).some(m => subjects.includes(subjectOf(m.q)))) return startMistakePractice(subjects);
      const bank = getQuestionBank().filter(b => subjects.includes(b.subject));
      if (bank.length) {
        builderState.category = bank[0].category;
        builderState.subjects = new Set(subjects);
        renderTopicBuilder();
      }
      document.getElementById('topic-builder-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    // ---- Dashboard card: topic test builder ----
    const builderState = { category: null, subjects: new Set(), difficulties: new Set(), types: new Set(), count: 10, mode: 'practice', freshOnly: false };

    function renderTopicBuilder() {
      const el = document.getElementById('topic-builder');
      const student = getCurrentStudent();
      if (!el || !student) return;
      if (!canUseFeature('topic_builder')) { el.innerHTML = lockedFeatureHtml('topic_builder', true); return; }
      const bank = getQuestionBank();
      const categories = [...new Set(bank.map(b => b.category))];

      if (!categories.length) {
        el.innerHTML = `<p class="text-slate-500 py-4 text-center">Unlock a paper or a pass to build topic tests from its questions.</p>
          <button onclick="navigate('tests')" class="w-full py-2 border border-slate-300 hover:bg-slate-50 font-bold rounded-lg">Browse the Exam Hub</button>`;
        return;
      }
      if (!categories.includes(builderState.category)) {
        builderState.category = categories[0];
        builderState.subjects = new Set();
        builderState.difficulties = new Set();
        builderState.types = new Set();
      }

      const inCat = bank.filter(b => b.category === builderState.category);
      const subjects = {};
      inCat.forEach(b => { subjects[b.subject] = (subjects[b.subject] || 0) + 1; });
      [...builderState.subjects].forEach(sub => { if (!subjects[sub]) builderState.subjects.delete(sub); });

      // Difficulty counts (1-5) within this exam — unrated questions (no difficulty set) are left out
      // of these chips entirely but still show up whenever no difficulty is picked, same as "no subject
      // picked means all subjects" below.
      const difficultyCounts = {};
      inCat.forEach(b => { if (b.difficulty != null) difficultyCounts[b.difficulty] = (difficultyCounts[b.difficulty] || 0) + 1; });
      [...builderState.difficulties].forEach(d => { if (!difficultyCounts[d]) builderState.difficulties.delete(d); });

      // Static vs Current Affairs — only shown when this exam's bank actually has both kinds, so a
      // category that's 100% static syllabus (the common case) doesn't get a filter with nothing to do.
      const typeCounts = { static: 0, ca: 0 };
      inCat.forEach(b => { typeCounts[b.contentType === 'ca' ? 'ca' : 'static']++; });
      [...builderState.types].forEach(t => { if (!typeCounts[t]) builderState.types.delete(t); });

      const pool = getBuilderPool(student);
      const available = pool.length;
      const count = Math.max(1, Math.min(builderState.count, available || 1));
      const scheme = EXAM_CATEGORIES[builderState.category]?.defaultScheme;
      const minutes = scheme ? Math.max(5, Math.ceil(count * scheme.duration / 100)) : 0;
      const locked = lockedQuestionCount(builderState.category);
      const onCls = 'border-amber-500 bg-amber-50 text-amber-900';
      const offCls = 'border-slate-200 text-slate-700 hover:border-slate-400';

      el.innerHTML = `
        <div>
          <label for="builder-category" class="block font-bold text-slate-700 mb-1">Exam</label>
          <select id="builder-category" onchange="setBuilderCategory(this.value)" class="w-full px-2.5 py-2 border rounded-lg bg-white outline-none">
            ${categories.map(c => `<option value="${c}" ${c === builderState.category ? 'selected' : ''}>${escapeHtml(EXAM_CATEGORIES[c]?.name || c)}</option>`).join('')}
          </select>
        </div>

        <div>
          <div class="flex justify-between items-center mb-1.5">
            <span class="font-bold text-slate-700">Subjects</span>
            <button onclick="toggleAllBuilderSubjects()" class="text-amber-700 font-bold hover:underline">${builderState.subjects.size === Object.keys(subjects).length ? 'Clear' : 'Select all'}</button>
          </div>
          <div class="flex flex-wrap gap-1.5" role="group" aria-label="Subjects">
            ${Object.entries(subjects).sort().map(([sub, n]) => {
              const on = builderState.subjects.has(sub);
              return `<button type="button" aria-pressed="${on}" data-subject="${escapeHtml(sub)}" onclick="toggleBuilderSubject(this.dataset.subject)"
                class="px-2.5 py-1 rounded-full border font-medium ${on ? onCls : offCls}">${on ? '✓ ' : ''}${escapeHtml(sub)} <span class="text-slate-400">${n}</span></button>`;
            }).join('')}
          </div>
          ${builderState.subjects.size ? '' : '<p class="text-[11px] text-slate-400 mt-1">No subject picked means all subjects.</p>'}
        </div>

        ${Object.keys(difficultyCounts).length ? `
        <div>
          <div class="flex justify-between items-center mb-1.5">
            <span class="font-bold text-slate-700">Difficulty</span>
            <button onclick="toggleAllBuilderDifficulties()" class="text-amber-700 font-bold hover:underline">${builderState.difficulties.size === Object.keys(difficultyCounts).length ? 'Clear' : 'Select all'}</button>
          </div>
          <div class="flex flex-wrap gap-1.5" role="group" aria-label="Difficulty">
            ${[1, 2, 3, 4, 5].filter(d => difficultyCounts[d]).map(d => {
              const on = builderState.difficulties.has(d);
              const label = d === 1 ? '1 · Easiest' : d === 5 ? '5 · Hardest' : d;
              return `<button type="button" aria-pressed="${on}" data-difficulty="${d}" onclick="toggleBuilderDifficulty(+this.dataset.difficulty)"
                class="px-2.5 py-1 rounded-full border font-medium ${on ? onCls : offCls}">${on ? '✓ ' : ''}${label} <span class="text-slate-400">${difficultyCounts[d]}</span></button>`;
            }).join('')}
          </div>
          ${builderState.difficulties.size ? '' : '<p class="text-[11px] text-slate-400 mt-1">No difficulty picked means all difficulties (including unrated questions).</p>'}
        </div>` : ''}

        ${(typeCounts.static && typeCounts.ca) ? `
        <div>
          <span class="font-bold text-slate-700 block mb-1.5">Type</span>
          <div class="flex flex-wrap gap-1.5" role="group" aria-label="Type">
            ${[['static', '📖 Static syllabus'], ['ca', '📰 Current Affairs']].map(([t, label]) => {
              const on = builderState.types.has(t);
              return `<button type="button" aria-pressed="${on}" data-type="${t}" onclick="toggleBuilderType(this.dataset.type)"
                class="px-2.5 py-1 rounded-full border font-medium ${on ? onCls : offCls}">${on ? '✓ ' : ''}${label} <span class="text-slate-400">${typeCounts[t]}</span></button>`;
            }).join('')}
          </div>
          ${builderState.types.size ? '' : '<p class="text-[11px] text-slate-400 mt-1">No type picked means both static and current affairs.</p>'}
        </div>` : ''}

        <label class="flex items-center gap-2 cursor-pointer text-slate-700">
          <input type="checkbox" ${builderState.freshOnly ? 'checked' : ''} onchange="builderState.freshOnly = this.checked; renderTopicBuilder()" class="rounded" />
          Leave out questions I've already answered correctly
        </label>

        <div>
          <div class="flex justify-between mb-1">
            <label for="builder-count" class="font-bold text-slate-700">Questions</label>
            <span class="text-slate-500"><b class="text-slate-900" id="builder-count-out">${available ? count : 0}</b> of ${available} available</span>
          </div>
          <input type="range" id="builder-count" min="1" max="${Math.max(1, available)}" step="1" value="${count}" ${available ? '' : 'disabled'}
            oninput="builderState.count = +this.value; document.getElementById('builder-count-out').innerText = this.value; updateBuilderTime()" class="w-full accent-amber-500" />
        </div>

        <div class="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Mode">
          <button type="button" role="radio" aria-checked="${builderState.mode === 'practice'}" onclick="builderState.mode = 'practice'; renderTopicBuilder()"
            class="p-2.5 rounded-lg border text-left ${builderState.mode === 'practice' ? onCls : offCls}">
            <b class="block">Practice</b><span class="text-[11px] text-slate-500">Answer and explanation after each question</span>
          </button>
          <button type="button" role="radio" aria-checked="${builderState.mode === 'timed'}" onclick="builderState.mode = 'timed'; renderTopicBuilder()"
            class="p-2.5 rounded-lg border text-left ${builderState.mode === 'timed' ? onCls : offCls}">
            <b class="block">Timed test</b><span class="text-[11px] text-slate-500" id="builder-time-note">OMR sheet, ${scheme ? `+${scheme.marksCorrect} / −${scheme.marksWrong}` : ''}, about ${minutes} min</span>
          </button>
        </div>

        <button onclick="startTopicTest()" ${available ? '' : 'disabled'} class="w-full py-2.5 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-lg disabled:opacity-40">
          ${available ? `Start ${builderState.mode === 'timed' ? 'timed test' : 'practice'}` : 'No questions match. Change the filters.'}
        </button>
        ${locked ? `<p class="text-[11px] text-slate-500 text-center">${locked} more question${locked > 1 ? 's' : ''} in this exam unlock with the
          ${(() => { const b = bundlesForSale(x => x.allAccess || x.categories.includes(builderState.category))[0];
                     return b ? `<button onclick="openBundleCheckout('${b.id}')" class="text-amber-700 font-bold hover:underline">${escapeHtml(b.name)}</button>` : 'a bundle'; })()}.</p>` : ''}`;
    }

    function getBuilderPool(student) {
      let pool = getQuestionBank().filter(b => b.category === builderState.category);
      if (builderState.subjects.size) pool = pool.filter(b => builderState.subjects.has(b.subject));
      if (builderState.difficulties.size) pool = pool.filter(b => b.difficulty != null && builderState.difficulties.has(b.difficulty));
      if (builderState.types.size) pool = pool.filter(b => builderState.types.has(b.contentType === 'ca' ? 'ca' : 'static'));
      if (builderState.freshOnly) {
        const hist = buildQuestionHistory(student.email);
        pool = pool.filter(b => !(hist[b.key] && hist[b.key].lastRight >= Math.max(hist[b.key].lastWrong, hist[b.key].lastSkip) && hist[b.key].lastRight > 0));
      }
      return pool;
    }

    function updateBuilderTime() {
      const scheme = EXAM_CATEGORIES[builderState.category]?.defaultScheme;
      const note = document.getElementById('builder-time-note');
      if (scheme && note) note.innerText = `OMR sheet, +${scheme.marksCorrect} / −${scheme.marksWrong}, about ${Math.max(5, Math.ceil(builderState.count * scheme.duration / 100))} min`;
    }

    function setBuilderCategory(cat) {
      builderState.category = cat;
      builderState.subjects = new Set();
      builderState.difficulties = new Set();
      builderState.types = new Set();
      renderTopicBuilder();
    }

    function toggleBuilderType(t) {
      if (builderState.types.has(t)) builderState.types.delete(t);
      else builderState.types.add(t);
      renderTopicBuilder();
    }

    function toggleBuilderSubject(sub) {
      if (builderState.subjects.has(sub)) builderState.subjects.delete(sub);
      else builderState.subjects.add(sub);
      renderTopicBuilder();
    }

    function toggleAllBuilderSubjects() {
      const all = [...new Set(getQuestionBank().filter(b => b.category === builderState.category).map(b => b.subject))];
      builderState.subjects = builderState.subjects.size === all.length ? new Set() : new Set(all);
      renderTopicBuilder();
    }

    function toggleBuilderDifficulty(d) {
      if (builderState.difficulties.has(d)) builderState.difficulties.delete(d);
      else builderState.difficulties.add(d);
      renderTopicBuilder();
    }

    function toggleAllBuilderDifficulties() {
      const all = [...new Set(getQuestionBank().filter(b => b.category === builderState.category && b.difficulty != null).map(b => b.difficulty))];
      builderState.difficulties = builderState.difficulties.size === all.length ? new Set() : new Set(all);
      renderTopicBuilder();
    }

    function startTopicTest() {
      const student = getCurrentStudent();
      if (!student || !canUseFeature('topic_builder')) return;
      const pool = getBuilderPool(student);
      if (!pool.length) return;
      const picked = shuffle(pool).slice(0, Math.min(builderState.count, pool.length));
      const catName = EXAM_CATEGORIES[builderState.category]?.defaultScheme.examBadge || 'Topic';
      const subjLabel = builderState.subjects.size ? [...builderState.subjects].join(', ') : 'All subjects';
      const title = `${catName} topic test: ${subjLabel}`;

      if (builderState.mode === 'practice') {
        return startPractice({ title, source: 'topic', items: picked.map(b => ({ key: b.key, q: b.q })) });
      }

      // Timed: a one-off paper run through the normal OMR engine, marked with the exam's scheme
      const base = EXAM_CATEGORIES[builderState.category].defaultScheme;
      const minutes = Math.max(5, Math.ceil(picked.length * base.duration / 100));
      activeTest = {
        id: 'custom_' + Date.now(),
        isCustom: true,
        category: builderState.category,
        title,
        price: 0,
        scheme: { ...base, examBadge: `${base.examBadge} · Topic`, duration: minutes, cutoff: +(base.cutoff * picked.length / 100).toFixed(2) },
        questions: picked.map(b => b.q)
      };
      userSelections = {};
      markedForReview = {};
      examEndsAt = Date.now() + minutes * 60 * 1000;
      openExamEngine();
    }

    // ---- Practice runner (one question at a time, instant feedback) ----
    let practice = null; // { title, source, items: [{key, q}], idx, answers: [{choice, correct}], lang }

    function startPractice(opts) {
      practice = { ...opts, idx: 0, answers: [], lang: currentLang || 'en' };
      openModal('practice-modal');
      renderPracticeQuestion();
    }

    function setPracticeLang(l) {
      if (!practice) return;
      practice.lang = l;
      renderPracticeQuestion();
    }

    function recordPracticeAnswer(key, isRight) {
      const email = normalizeEmail(currentUser.email);
      const log = practiceLog[email] = practiceLog[email] || {};
      const e = log[key] = log[key] || { wrongCount: 0 };
      if (isRight) e.rightAt = Date.now();
      else { e.wrongAt = Date.now(); e.wrongCount = (e.wrongCount || 0) + 1; }
      savePracticeLog();
    }

    function answerPractice(letter) {
      if (!practice || practice.answers[practice.idx]) return;
      const { key, q } = practice.items[practice.idx];
      const isRight = letter === q.correct;
      practice.answers[practice.idx] = { choice: letter, correct: isRight };
      // A whole-paper Practice Mode attempt is scored and downloadable on its own (see
      // finishPaperPractice) but deliberately does NOT feed the "incorrect questions" mistakes
      // bucket — that's reserved for mistakes/topic-builder practice.
      if (practice.source !== 'paper') recordPracticeAnswer(key, isRight);
      renderPracticeQuestion();
    }

    function skipPractice() {
      if (!practice) return;
      practice.answers[practice.idx] = { choice: null, correct: false, skipped: true };
      nextPractice();
    }

    function nextPractice() {
      if (!practice) return;
      practice.idx++;
      renderPracticeQuestion();
    }

    // Exit is safe for a whole-paper Practice Mode attempt: if you've answered at least one
    // question, closing mid-way submits whatever you've done so far (the rest count as
    // unattempted) instead of silently throwing the session away — same idea as "Submit OMR"
    // being available at any time on a real test. Nothing to submit yet? Just closes, no prompt.
    async function closePractice() {
      if (practice && practice.source === 'paper' && practice.idx < practice.items.length) {
        const answeredSoFar = practice.answers.filter(Boolean).length;
        if (answeredSoFar > 0) {
          if (!confirm(`Submit what you've answered so far (${answeredSoFar} of ${practice.items.length}) as a practice attempt?\n\nThe rest will count as unattempted, and you can download the result from your dashboard afterward. This can't be resumed once submitted.`)) return;
          await finishPaperPractice();
        }
      }
      closeModal('practice-modal');
      practice = null;
      renderDashboard();
    }

    function renderPracticeQuestion() {
      const total = practice.items.length;
      const done = practice.answers.filter(Boolean).length;
      document.getElementById('practice-title').innerText = practice.title;
      document.getElementById('practice-bar').style.width = `${Math.round(done / total * 100)}%`;
      ['en', 'kn'].forEach(l => {
        const b = document.getElementById(`practice-lang-${l}`);
        b.className = `px-2 py-0.5 rounded font-bold ${practice.lang === l ? 'bg-slate-900 text-white' : 'text-slate-500'}`;
      });
      const body = document.getElementById('practice-body');
      const footer = document.getElementById('practice-footer');

      if (practice.idx >= total) return renderPracticeSummary();

      const { q } = practice.items[practice.idx];
      const ans = practice.answers[practice.idx];
      const text = practice.lang === 'kn' ? (q.q_kn || q.q_en) : q.q_en;
      const opts = practice.lang === 'kn' ? (q.options_kn && q.options_kn.some(Boolean) ? q.options_kn : q.options_en) : q.options_en;
      document.getElementById('practice-progress').innerText = `Question ${practice.idx + 1} of ${total}`;

      body.innerHTML = `
        <div class="flex items-center gap-2 mb-3 text-[11px]">
          <span class="px-2 py-0.5 rounded bg-slate-100 text-slate-600 font-medium">${escapeHtml(subjectOf(q))}</span>
          ${practice.source === 'mistakes' ? '<span class="px-2 py-0.5 rounded bg-rose-50 text-rose-700 font-medium">You missed this before</span>' : ''}
        </div>
        <div class="font-medium text-slate-900 leading-relaxed mb-4">${renderQuestionTextHtml(text)}</div>
        ${(() => {
          const qImg = practice.lang === 'kn' ? (q.image_url_kn || q.image_url) : q.image_url;
          return isRealImageUrl(qImg) ? `<img src="${escapeHtml(qImg)}" alt="Question diagram" class="max-w-full max-h-72 rounded-lg border border-slate-200 mb-4 mx-auto block" />` : '';
        })()}
        <div class="space-y-2">
          ${['A', 'B', 'C', 'D'].map((l, i) => {
            let cls = 'border-slate-200 hover:bg-slate-50 cursor-pointer';
            let mark = '';
            if (ans) {
              if (l === q.correct) { cls = 'border-emerald-500 bg-emerald-50 text-emerald-900'; mark = '✓'; }
              else if (l === ans.choice) { cls = 'border-rose-400 bg-rose-50 text-rose-900'; mark = '✗'; }
              else cls = 'border-slate-200 text-slate-400';
            }
            return `<button type="button" ${ans ? 'disabled' : ''} onclick="answerPractice('${l}')"
              class="w-full flex items-center gap-3 p-3 rounded-lg border text-left text-xs ${cls}">
              <span class="w-6 h-6 shrink-0 rounded-full border flex items-center justify-center font-bold">${mark || l}</span>
              <span>${escapeHtml(opts[i] || '')}</span>
            </button>`;
          }).join('')}
        </div>
        ${ans ? `
          <div class="mt-4 p-3 rounded-lg border text-xs ${ans.correct ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-amber-50 border-amber-200 text-amber-950'}">
            <b>${ans.correct ? (practice.source === 'mistakes' ? 'Correct. This one is off your mistakes list.' : 'Correct.') : `Not quite. The answer is ${q.correct}.`}</b> ${askedBadgeHtml(q)}
            <div class="mt-1 text-slate-700">${escapeHtml(practice.lang === 'kn' ? (q.exp_kn || q.exp || '') : (q.exp || ''))}</div>
            ${(() => {
              const expImg = practice.lang === 'kn' ? (q.exp_image_url_kn || q.exp_image_url) : q.exp_image_url;
              return isRealImageUrl(expImg) ? `<img src="${escapeHtml(expImg)}" alt="Explanation diagram" class="max-w-full max-h-72 rounded-lg border border-slate-200 mt-2 mx-auto block" />` : '';
            })()}
          </div>` : ''}`;

      footer.innerHTML = ans
        ? `<span class="text-slate-400">Keys: Enter for next</span>
           <button onclick="nextPractice()" class="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-lg">${practice.idx + 1 < total ? 'Next question' : 'See summary'}</button>`
        : `<span class="text-slate-400">Keys: A–D or 1–4 to answer</span>
           <button onclick="skipPractice()" class="px-4 py-2 border border-slate-300 hover:bg-slate-50 font-bold rounded-lg">Skip</button>`;
    }

    function renderPracticeSummary() {
      const total = practice.items.length;
      const right = practice.answers.filter(a => a && a.correct).length;
      const wrong = practice.answers.filter(a => a && !a.correct && !a.skipped).length;
      const skipped = total - right - wrong;

      document.getElementById('practice-progress').innerText = 'Finished';
      document.getElementById('practice-bar').style.width = '100%';

      if (practice.source === 'paper') return renderPaperPracticeSummary(right, wrong, skipped, total);

      const student = getCurrentStudent();
      const includeSkipped = document.getElementById('mistakes-include-skipped').checked;
      let remaining = student ? getMistakes(student.email, includeSkipped) : [];
      if (practice.subject) remaining = remaining.filter(m => subjectOf(m.q) === practice.subject);

      document.getElementById('practice-body').innerHTML = `
        <div class="text-center py-4">
          <div class="text-4xl font-black text-slate-900">${right} / ${total}</div>
          <p class="text-slate-500 mt-1">${Math.round(right / total * 100)}% correct</p>
        </div>
        <div class="grid grid-cols-3 gap-2 text-center text-xs my-4">
          <div class="p-3 rounded-lg bg-emerald-50 text-emerald-800"><b class="block text-lg">${right}</b>${practice.source === 'mistakes' ? 'Fixed' : 'Correct'}</div>
          <div class="p-3 rounded-lg bg-rose-50 text-rose-800"><b class="block text-lg">${wrong}</b>Wrong</div>
          <div class="p-3 rounded-lg bg-slate-50 text-slate-700"><b class="block text-lg">${skipped}</b>Skipped</div>
        </div>
        <p class="text-xs text-slate-600 text-center">${remaining.length
          ? `${remaining.length} question${remaining.length > 1 ? 's' : ''} still on your mistakes list${practice.subject ? ` for ${escapeHtml(practice.subject)}` : ''}.`
          : 'Your mistakes list is clear.'}${practice.source === 'topic' && wrong ? ' The ones you missed today have been added to it.' : ''}</p>`;
      document.getElementById('practice-footer').innerHTML = `
        <button onclick="closePractice()" class="px-4 py-2 border border-slate-300 hover:bg-slate-50 font-bold rounded-lg">Close</button>
        ${remaining.length ? `<button onclick="practiseRemaining()" class="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-lg">Practise remaining mistakes</button>` : ''}`;
    }

    // Summary screen for a whole-paper Practice Mode run: shows a real score (the paper's own
    // negative-marking scheme applied), then saves it as a downloadable attempt in the background —
    // same shape as a normal OMR submission, just tagged mode: 'practice' (see finishPaperPractice).
    function renderPaperPracticeSummary(right, wrong, skipped, total) {
      const s = practice.paper.scheme;
      const totalScore = (right * s.marksCorrect - wrong * s.marksWrong);
      const maxMarks = total * s.marksCorrect;

      document.getElementById('practice-body').innerHTML = `
        <div class="text-center py-4">
          <div class="text-4xl font-black text-slate-900">${totalScore.toFixed(2)} <span class="text-lg text-slate-400 font-bold">/ ${maxMarks.toFixed(0)}</span></div>
          <p class="text-slate-500 mt-1">${s.examBadge} scheme: +${s.marksCorrect} / −${s.marksWrong}</p>
        </div>
        <div class="grid grid-cols-3 gap-2 text-center text-xs my-4">
          <div class="p-3 rounded-lg bg-emerald-50 text-emerald-800"><b class="block text-lg">${right}</b>Correct</div>
          <div class="p-3 rounded-lg bg-rose-50 text-rose-800"><b class="block text-lg">${wrong}</b>Wrong</div>
          <div class="p-3 rounded-lg bg-slate-50 text-slate-700"><b class="block text-lg">${skipped}</b>Unattempted</div>
        </div>
        <p class="text-xs text-slate-500 text-center" id="practice-save-status">Saving this attempt to your dashboard…</p>`;
      document.getElementById('practice-footer').innerHTML = `
        <button onclick="closePractice()" class="px-4 py-2 border border-slate-300 hover:bg-slate-50 font-bold rounded-lg">Close</button>
        <span id="practice-download-slot"></span>`;

      finishPaperPractice().then(() => {
        const statusEl = document.getElementById('practice-save-status');
        const slot = document.getElementById('practice-download-slot');
        if (!statusEl || !slot) return; // modal already closed
        if (practice && practice.savedAttempt) {
          statusEl.textContent = 'Saved — find it any time in "My Completed Mock Tests" on your dashboard.';
          slot.innerHTML = `<button onclick="downloadAttemptPdf('${practice.savedAttempt.id}')" class="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-lg">⬇ Download PDF</button>`;
        } else {
          statusEl.textContent = "Couldn't save this attempt to the cloud — check your connection. Closing and retaking it in Practice Mode will try again.";
        }
      });
    }

    // Builds and saves the attempt record for a finished (or early-exited) whole-paper Practice
    // Mode run — same record shape evaluateOMRSubmission() writes for a real OMR test, just tagged
    // mode: 'practice', so it rides the existing dashboard list + PDF download for free, while
    // staying out of peer percentile stats (see computeAndShowPercentile) and the mistakes bucket
    // (buildQuestionHistory). Guarded so it only ever inserts once per practice session, however
    // it's reached (finishing naturally, or exiting early via closePractice()).
    async function finishPaperPractice() {
      if (!practice || practice.source !== 'paper' || practice.saved) return;
      practice.saved = true;

      const paper = practice.paper;
      const s = paper.scheme;
      const selections = {};
      practice.answers.forEach((a, idx) => { if (a && a.choice) selections[idx + 1] = a.choice; });

      let correct = 0, wrong = 0;
      paper.questions.forEach((q, idx) => {
        const choice = selections[idx + 1];
        if (!choice) return;
        if (choice === q.correct) correct++; else wrong++;
      });
      const totalScore = (correct * s.marksCorrect) - (wrong * s.marksWrong);
      const maxMarks = paper.questions.length * s.marksCorrect;
      const attempted = correct + wrong;
      const accuracy = attempted > 0 ? ((correct / attempted) * 100).toFixed(1) : 0;

      const attemptRecord = {
        id: 'att_' + Date.now(),
        user_email: currentUser ? normalizeEmail(currentUser.email) : null,
        user_name: currentUser ? currentUser.name : null,
        date: new Date().toLocaleDateString('en-GB'),
        paper_id: paper.id,
        paper_title: paper.title,
        category: paper.category,
        is_custom: !!paper.isCustom,
        badge: s.examBadge,
        score: parseFloat(totalScore.toFixed(2)),
        max_marks: parseFloat(maxMarks.toFixed(0)),
        accuracy: parseFloat(accuracy),
        scheme_desc: `+${s.marksCorrect} / -${s.marksWrong}`,
        passed: totalScore >= s.cutoff,
        user_selections: selections,
        questions_snapshot: JSON.parse(JSON.stringify(paper.questions)),
        scheme_snapshot: { ...s },
        mode: 'practice'
      };

      const { error } = await supabaseClient.from('attempts').insert([attemptRecord]);
      if (error) {
        console.error('Failed to save practice attempt:', fmtErr(error));
        practice.saved = false; // allow a retry if they close and reopen
        return;
      }

      const localAttempt = {
        id: attemptRecord.id, userEmail: attemptRecord.user_email, userName: attemptRecord.user_name,
        date: attemptRecord.date, paperId: attemptRecord.paper_id, paperTitle: attemptRecord.paper_title,
        category: attemptRecord.category, isCustom: attemptRecord.is_custom, badge: attemptRecord.badge,
        score: attemptRecord.score.toFixed(2), maxMarks: attemptRecord.max_marks.toFixed(0),
        accuracy: attemptRecord.accuracy.toString(), schemeDesc: attemptRecord.scheme_desc,
        passed: attemptRecord.passed, userSelections: attemptRecord.user_selections,
        questionsSnapshot: attemptRecord.questions_snapshot, schemeSnapshot: attemptRecord.scheme_snapshot,
        mode: attemptRecord.mode
      };
      userAttempts.unshift(localAttempt);
      practice.savedAttempt = localAttempt;
      renderDashboard();
    }

    function practiseRemaining() {
      // Prefer the multi-subject list (set by startMistakePractice for a grouped row) over the
      // single `subject` field, which is deliberately null whenever more than one subject was
      // practised -- falling back to it covers every other, single-subject-or-none caller.
      const subjectArg = (practice && practice.subjects && practice.subjects.length) ? practice.subjects : (practice ? practice.subject : null);
      closeModal('practice-modal');
      startMistakePractice(subjectArg || undefined);
    }

    // Keyboard answers while practising
    document.addEventListener('keydown', e => {
      if (!practice || document.getElementById('practice-modal').classList.contains('hidden')) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      const k = e.key.toUpperCase();
      const map = { '1': 'A', '2': 'B', '3': 'C', '4': 'D', A: 'A', B: 'B', C: 'C', D: 'D' };
      if (practice.idx < practice.items.length && !practice.answers[practice.idx] && map[k]) { e.preventDefault(); answerPractice(map[k]); }
      else if (e.key === 'Enter' && practice.answers[practice.idx]) { e.preventDefault(); nextPractice(); }
      else if (e.key === 'Escape') closePractice();
    });

    function renderPerformanceAnalysis(attempts) {
      const section = document.getElementById('dash-analysis-section');
      const lockedBox = document.getElementById('dash-analysis-locked');
      lockedBox.classList.add('hidden');
      if (getCurrentStudent() && !canUseFeature('analysis')) {
        section.classList.add('hidden');
        if (featureAccess.analysis !== 'off') { lockedBox.innerHTML = lockedFeatureHtml('analysis'); lockedBox.classList.remove('hidden'); }
        return;
      }
      if (!attempts.length) { section.classList.add('hidden'); return; }
      section.classList.remove('hidden');

      // NOTE: subject-wise breakdown used to be computed and rendered here too (into a #dash-subjects
      // panel that no longer exists) — that responsibility now lives entirely in
      // renderWeaknessHeatmap() below, which also gained this function's "Practise" button. This
      // function now only handles the Score Trend chart.

      // Trend: oldest → newest, score as % of max
      const pts = attempts.slice(0, 10).reverse().map(a => {
        const max = parseFloat(a.maxMarks) || 1;
        return Math.max(0, Math.min(100, Math.round(parseFloat(a.score) / max * 100)));
      });
      const W = 260, H = 110, pad = 14;
      const x = i => pts.length === 1 ? W / 2 : pad + i * (W - 2 * pad) / (pts.length - 1);
      const y = v => H - pad - v * (H - 2 * pad) / 100;
      const line = pts.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
      const last = pts[pts.length - 1];
      const change = pts.length > 1 ? last - pts[0] : null;
      document.getElementById('dash-trend').innerHTML = `
        <svg viewBox="0 0 ${W} ${H}" class="w-full h-auto" role="img" aria-label="Score trend over your last ${pts.length} attempts">
          <line x1="${pad}" x2="${W - pad}" y1="${y(50)}" y2="${y(50)}" stroke="#e2e8f0" stroke-dasharray="3 3" />
          <text x="${W - pad}" y="${y(50) - 3}" text-anchor="end" font-size="8" fill="#94a3b8">50%</text>
          <path d="${line}" fill="none" stroke="#0f172a" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
          ${pts.map((v, i) => `<circle cx="${x(i)}" cy="${y(v)}" r="3" fill="${i === pts.length - 1 ? '#f59e0b' : '#0f172a'}" />`).join('')}
        </svg>
        <p class="text-xs text-slate-600 mt-2">Latest: <b>${last}%</b>${change === null ? '' : ` · <span class="${change >= 0 ? 'text-emerald-700' : 'text-rose-700'} font-bold">${change >= 0 ? '+' : ''}${change} pts</span> since your ${pts.length === 10 ? '10th-last' : 'first'} attempt`}</p>`;
    }

    // "My access" panel: exactly what this login has unlocked
    function renderMyAccess() {
      const box = document.getElementById('dash-access-section');
      const student = getCurrentStudent();
      if (!student) { box.classList.add('hidden'); return; }
      box.classList.remove('hidden');

      const myAttempts = getVisibleAttempts();

      // Test series
      const testsBox = document.getElementById('dash-my-tests');
      const unlockedPapers = testsCatalog.filter(p => isTestUnlockedForUser(p.id));
      const lockedCount = testsCatalog.length - unlockedPapers.length;

      const paperCardHtml = p => {
        const tries = myAttempts.filter(a => a.paperId === p.id);
        const best = tries.length ? Math.max(...tries.map(a => parseFloat(a.score))).toFixed(2) : null;
        const status = tries.length
          ? `Attempted ${tries.length} time${tries.length > 1 ? 's' : ''}. Best score ${best}.`
          : 'Not attempted yet.';
        return `
          <div class="flex items-center justify-between gap-3 p-3 bg-slate-50 border rounded-xl">
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <span class="px-2 py-0.5 bg-amber-100 text-amber-900 rounded text-[10px] font-bold">${escapeHtml(p.scheme.examBadge)}</span>
                ${p.price === 0 ? '<span class="text-[10px] font-bold text-emerald-600">Free</span>'
                  : activeBundlesFor(student).some(b => bundleCoversPaper(b, p))
                    ? '<span class="text-[10px] font-bold text-emerald-700">Included in your pass</span>'
                    : '<span class="text-[10px] font-bold text-slate-500">Purchased</span>'}
              </div>
              <div class="font-bold text-slate-900 mt-1 truncate">${escapeHtml(p.title)}</div>
              <div class="text-[11px] text-slate-500">${status}</div>
            </div>
            <div class="shrink-0 flex flex-col gap-1.5 items-stretch">
              <button onclick="openExamModePicker('${p.id}')" class="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg font-bold text-[11px]">
                ${tries.length ? 'Retake' : 'Start'}
              </button>
              <button onclick="launchExamPaperPractice('${p.id}')" class="px-3 py-1 border border-slate-300 hover:bg-slate-50 text-slate-700 rounded-lg font-bold text-[10px]" title="Untimed, one question at a time, answer shown immediately">
                🎯 Practice
              </button>
            </div>
          </div>`;
      };

      if (unlockedPapers.length === 0) {
        testsBox.innerHTML = '<p class="text-slate-400 py-4 text-center">No test papers unlocked yet. Browse the Exam Hub to unlock one.</p>';
      } else {
        // GROUPED BY ATTEMPT STATUS: a student holding even one category-wide or all-access bundle
        // can have 30+ unlocked papers (see the admin's own paper-count/scale concerns elsewhere in
        // this project) -- an undifferentiated flat list is exactly where a newly-unlocked paper
        // goes unnoticed among ones already attempted. Papers never attempted (the ones actually
        // worth noticing) always render first and in full; papers already attempted collapse into a
        // closed <details> below so a long history never pushes a new, un-attempted paper out of the
        // immediately-visible area.
        const notAttempted = unlockedPapers.filter(p => !myAttempts.some(a => a.paperId === p.id));
        const attempted = unlockedPapers.filter(p => myAttempts.some(a => a.paperId === p.id));

        const summaryHtml = `<p class="text-[11px] text-slate-500 pb-1">${unlockedPapers.length} test paper${unlockedPapers.length > 1 ? 's' : ''} unlocked — <b class="text-amber-700">${notAttempted.length} not attempted yet</b>, ${attempted.length} already attempted.</p>`;
        const notAttemptedHtml = notAttempted.length
          ? `<div class="space-y-2">${notAttempted.map(paperCardHtml).join('')}</div>`
          : (attempted.length ? '<p class="text-emerald-700 text-[11px] font-bold py-1">✓ You’ve attempted every unlocked paper.</p>' : '');
        const attemptedHtml = attempted.length
          ? `<details class="mt-2"><summary class="cursor-pointer text-[11px] font-bold text-slate-500 py-1">Previously attempted (${attempted.length})</summary><div class="space-y-2 pt-1">${attempted.map(paperCardHtml).join('')}</div></details>`
          : '';

        testsBox.innerHTML = summaryHtml + notAttemptedHtml + attemptedHtml;
      }
      if (lockedCount > 0) {
        testsBox.innerHTML += `<p class="text-[11px] text-slate-400 pt-1">${lockedCount} more paper${lockedCount > 1 ? 's are' : ' is'} available to unlock in the Exam Hub.</p>`;
      }

      // Study material: paid pages and PDFs this student can open
      const materialBox = document.getElementById('dash-my-material');
      if (!canUseFeature('material')) {
        materialBox.innerHTML = featureAccess.material === 'off' ? '<p class="text-slate-400">Not available.</p>' : lockedFeatureHtml('material', true);
      } else {
      const pages = customPages.filter(pg => isGatedPage(pg) && isPageUnlockedForUser(pg) && !pageAncestry(pg).slice(0, -1).some(isGatedPage));
      const pdfs = pdfVault.filter(d => !(d.access === 'free' || d.price === 0) && isPdfUnlockedForUser(d));
      const items = [
        ...pages.map(pg => `<button onclick="renderDynamicCustomPage('${pg.id}')" class="block w-full text-left p-2 bg-slate-50 border rounded-lg hover:bg-amber-50"><span class="text-slate-400">Page:</span> <b class="text-slate-800">${escapeHtml(pg.title)}</b></button>`),
        ...pdfs.map(d => `<button onclick="downloadOrOpenPdf('${d.id}')" class="block w-full text-left p-2 bg-slate-50 border rounded-lg hover:bg-amber-50"><span class="text-slate-400">PDF:</span> <b class="text-slate-800">${escapeHtml(d.title)}</b></button>`)
      ];
      materialBox.innerHTML = items.length ? items.join('') : '<p class="text-slate-400">No paid pages or PDFs unlocked yet. Free material is open to everyone.</p>';
      }

      // Account
      const fmt = iso => iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : null;
      document.getElementById('dash-my-account').innerHTML = `
        <div><b class="text-slate-800">${escapeHtml(student.name || currentUser.name)}</b></div>
        <div>${escapeHtml(student.email)}</div>
        ${student.createdAt ? `<div>Member since ${fmt(student.createdAt)}</div>` : ''}
        <div>${student.passes.length ? 'Your bundles:' + student.passes.map(k => {
          const exp = (student.passExpiry || {})[k];
          const expired = isPassExpired(student, k);
          return `<div class="${expired ? 'text-slate-400' : 'text-emerald-700'} font-bold">• ${escapeHtml(bundleLabel(k))} <span class="font-normal ${expired ? 'text-rose-600' : 'text-slate-500'}">${exp ? (expired ? 'expired ' : 'valid till ') + fmtDate(exp) : 'no expiry'}</span>${expired && getBundle(k)?.active ? ` <button onclick="openBundleCheckout('${k}')" class="text-amber-700 underline font-bold">Renew</button>` : ''}</div>`;
        }).join('') : 'No bundles yet'}</div>
        <div>${student.passwordHash ? 'Password login enabled' : 'No password set yet'}</div>
        <button onclick="openLoginModal(); startOtpFlow('reset', '${student.email}')" class="text-amber-600 font-bold hover:underline pt-1">${student.passwordHash ? 'Change password' : 'Set a password'}</button>
        <div class="border-t pt-2 mt-2">
          ${student.telegramChatId
            ? `<div class="text-emerald-700 font-bold">✓ Telegram connected</div>
               <div class="text-[11px] text-slate-500 mt-0.5">You'll get alerts here (e.g. when a payment is approved).</div>
               <button onclick="disconnectTelegram()" class="text-rose-600 font-bold hover:underline pt-1">Disconnect</button>`
            : `<div class="text-slate-600">Connect Telegram to get instant alerts.</div>
               <button onclick="connectTelegram()" class="text-sky-700 font-bold hover:underline pt-1">Connect Telegram</button>
               <button onclick="refreshTelegramConnectionStatus()" class="text-slate-400 hover:underline pt-1 ml-2 text-[11px]">Already tapped Start? Refresh</button>`
          }
        </div>
      `;
    }

    // ---- Per-student Telegram connect flow (task #198) ----
    // Full round trip: this generates a one-time token and saves it on the student's own row (via a
    // SECURITY DEFINER RPC -- students_update is admin-only), then opens the bot's deep link with
    // that token as the /start payload. Telegram POSTs the /start to the telegram-webhook Edge
    // Function, which matches the token back to this row and writes telegram_chat_id -- entirely
    // outside this browser tab, which is why there's no way to auto-detect completion; the student
    // either reloads later or taps "Already tapped Start? Refresh".
    async function connectTelegram() {
      const student = getCurrentStudent();
      if (!student) return;
      const settings = await fetchCloudAppSetting('telegram_settings');
      const botUsername = settings && settings.botUsername;
      if (!botUsername) return alert("Telegram connect isn't set up yet on this site. Please check back soon.");
      const token = randomHex(16);
      try {
        const { error } = await supabaseClient.rpc('student_set_telegram_connect_token', { p_token: token });
        if (error) throw error;
      } catch (err) {
        return alert("Couldn't start the connection: " + (err.message || err));
      }
      window.open(`https://t.me/${botUsername}?start=${token}`, '_blank', 'noopener');
    }

    async function refreshTelegramConnectionStatus() {
      const student = getCurrentStudent();
      if (!student) return;
      try {
        const { data, error } = await supabaseClient.from('students').select('telegram_chat_id').eq('email', student.email).maybeSingle();
        if (error) throw error;
        student.telegramChatId = (data && data.telegram_chat_id) || null;
        renderMyAccess();
        if (!student.telegramChatId) alert("Not connected yet — make sure you tapped \"Start\" in the Telegram chat, then try Refresh again.");
      } catch (err) {
        alert("Couldn't check connection status: " + (err.message || err));
      }
    }

    async function disconnectTelegram() {
      if (!confirm('Disconnect Telegram? You will stop getting alerts there.')) return;
      const student = getCurrentStudent();
      if (!student) return;
      try {
        const { error } = await supabaseClient.rpc('student_clear_telegram_connection');
        if (error) throw error;
        student.telegramChatId = null;
        renderMyAccess();
      } catch (err) {
        alert("Couldn't disconnect: " + (err.message || err));
      }
    }

    // Compact "Jump to a Test" widget, directly on the default dashboard view (#dash-tests-jump in
    // index.html) -- NOT inside the My Entitlements modal. renderMyAccess()'s full card list (with
    // its not-attempted/attempted split) only renders once that modal is opened, so a student who
    // never opens it has no way to even see what they've unlocked. This stays a single compact row
    // (category select -> paper select -> Start) rather than reintroducing the whole card list,
    // which is exactly what got it moved off the dashboard in the first place (see the note by
    // #dash-tests-jump in index.html).
    function renderTestsJumpWidget() {
      const wrap = document.getElementById('dash-tests-jump');
      if (!wrap) return;
      const student = getCurrentStudent();
      if (!student) { wrap.classList.add('hidden'); return; }
      wrap.classList.remove('hidden');

      const unlockedPapers = testsCatalog.filter(p => isTestUnlockedForUser(p.id));
      document.getElementById('dash-tests-jump-count').innerText = unlockedPapers.length;

      const controls = document.getElementById('dash-tests-jump-controls');
      const empty = document.getElementById('dash-tests-jump-empty');
      if (!unlockedPapers.length) {
        controls.classList.add('hidden');
        empty.classList.remove('hidden');
        return;
      }
      controls.classList.remove('hidden');
      empty.classList.add('hidden');

      const catSel = document.getElementById('dash-jump-category');
      const categories = [...new Set(unlockedPapers.map(p => p.category))];
      const prevCat = catSel.value;
      catSel.innerHTML = categories.map(c => `<option value="${c}">${escapeHtml(categoryDisplayName(c))}</option>`).join('');
      catSel.value = categories.includes(prevCat) ? prevCat : categories[0];
      // Nothing to pick between when every unlocked paper is in one category -- hide the dropdown
      // rather than show a disabled single-option select.
      document.getElementById('dash-jump-category-wrap').classList.toggle('hidden', categories.length <= 1);

      renderTestsJumpPaperOptions();
    }

    function renderTestsJumpPaperOptions() {
      const catSel = document.getElementById('dash-jump-category');
      const paperSel = document.getElementById('dash-jump-paper');
      if (!catSel || !paperSel) return;
      const myAttempts = getVisibleAttempts();
      const papersInCat = testsCatalog.filter(p => isTestUnlockedForUser(p.id) && p.category === catSel.value);
      // Never-attempted papers first (and flagged) -- same "don't bury what's new" idea as the
      // My Entitlements list, just inside a dropdown's option order this time.
      const notAttempted = papersInCat.filter(p => !myAttempts.some(a => a.paperId === p.id));
      const attempted = papersInCat.filter(p => myAttempts.some(a => a.paperId === p.id));
      const optionHtml = (p, isNew) => `<option value="${p.id}">${isNew ? '🆕 ' : ''}${escapeHtml(p.title)}</option>`;
      paperSel.innerHTML = notAttempted.map(p => optionHtml(p, true)).join('') + attempted.map(p => optionHtml(p, false)).join('');
    }

    function startJumpedTest() {
      const paperSel = document.getElementById('dash-jump-paper');
      if (!paperSel || !paperSel.value) return alert('Pick a paper first.');
      openExamModePicker(paperSel.value);
    }

    let lastSubmittedAttemptId = null;

    // Question paper + the student's answers + key + explanations, laid out for "Save as PDF"
    // Lightened Evolve+ logo watermark shown on every page of the downloaded/printed result
    // PDF (attemptSheetHtml below). Purely decorative (branding + a mild copy deterrent) — never
    // affects scoring or the answer content. Stored as one small base64 PNG so the print popup
    // window (which loads no other app assets) can render it fully offline.
    const RESULT_PDF_WATERMARK_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAQQAAAEECAYAAADOCEoKAAEAAElEQVR42sy9d3gc1fU+/t47bVerVe+yLMtytzG40Ysx1fQWIAkOPRBCDRBqgBAIIQQIJdQQegndNAOmGINtjDEG27g3FauupF2ttszMnXt/f9yZ3ZUsybIhn+/Pz+PHsrS7mrlzz7nnvOc97yEO5yoBOFJ/CAgEBAggBAWRPyMEEAI7/PFeDYHUa/u+AujnjYP+ISBEQIiB3iu/T9yvRZ/XkMzv7XBdBN4PBrwX748gFETw1IoMsAaDXZ/o73NTnw9KCOEiY52HvELe+3bx50IISgjhyFg99Lpa93oJhnqzqTUmfT5nKGsECAoQ3vs5DeUz3PcN+NlIrX7vf3e2P4n7HbGT6x7CNabuacfXDnUvCYD2ts8hWU/q+lNPeYjPs59fJlJbpNcmFWSACxbeVfDeGw90d5yB3MQCnIMKwemAy+Rtp34+v9f3yI73178zyLjzlCFJR5f+/pDvImVkIuP9A64fARcA3enmAnH/ldfoXac08N7GMJCzSL82vXqir4Mk4PJmB3jmqWfbe41F6tpAscPvJ/2uUcqoU89JuO8lO9v2PL0uGeuTeW8CNHV37l4iBANcR+YTSRuTd087vl4MxTL5QK/d6V7yni16r+3Qdl/ms3NtsN9fuOMzov1dxKCGP0SjppSwwRYtc8Nmfu1tWELAe2/0vhs6/d7BTsrBjSJ9z6K/nxHwzI062EPp36AFCMHAJ3mGs8p88L2vD/L3EvBMJ50+6dPr5xlAf+s2sJMZ7NmIAdbPvZZ+70feM7xr8J4PEb2sMfMae68P4Rjo8wdbw37eQzLXN7VWu3A4uZ/R3/Mb8hrv7p8+n08GiSB3uL5MR5hhuTteM9nhsCScc7pjODlQmLnrIe1g7+3/hNuVcEKevkN9/4BB407C717rAJLahMS7h4zNj//1Rhm6V+73WoYSgrr3hKGGqru6P/o6s91970DeCkLswt5KnaBUDPL63bGBndkH51wl/w/2S3/7PZUIcS7oruf4/7uF2pkXHPrptwvGmZnQ/f/JqIeIwuxyYubeIyHwsKJBMKD/u2cuHW76dNwd9OnnWM+h3msa/yG7Fnr8hN/9c659eh0EJaAcBHxHZ5AZvu8kjRgo9Bv0godwEvcNhb3vDfa5O/ysv3RjgGsj/z9zBn3TD9GfYxwkC975TqASxBMZUcAQ7tuL+Hf2HAgGRw8GBLQoZb1Sjd2NjIaE8AztPYPda2p//kzOoK8tDSVl/on7LJU6CMioig6Wu4ghbpTBDHlnudGQcqI+n90XfxgKjkAGwzB24dr+l9FPXzyhP6ecWocBsIC+G4bAw80zP4dTCWQKQHBVgksiDehJYJeSQYAwkrGipLd7koaciU94TqL3mvdbAUm9ZiiG2N/n7M4zHOJ7dhWr2ul7+3wv8152y/B34/rIjoejQL/5xCA5VX/4wE5DGe9ko5T9T3MnQiA4T1/LLp76meHkQKGld6+pkHEAHKFfbKKf60mtnfuvGPCUGKgkJiiRXj5lzGnAiHBCCRdulYjsJC3oizFIoJJT+Su9ExEAyfgdhLKhLq5X/RJCUJpxr72cmwvkZd77kMJ8LxXq89qhYkT9ppBD+Jy+3+8vUh7wxO/nvnY3Ldgh5RrqfadSSMJ7gYo/d76zw4IJQQmlTAwhDfkp3nhQA880WPSpLqQQ8d5h6091XgSAGGCT7ezh9+YwZJygntETyoYCAAohKHeS+XDMPMHtAISjC+EY4MyfdiCEgyomIWqCUDUBxYhQxR8iVLGGcp+cOzpJlbLczyPe10NbqUGrMrty4u3EGffrzAcBXXeH9+EBh/+LcH930lAC8AHvw43oduoQfnYA6X8EwAwUCez0ZOnnevqjtQw1ChKDGCfpL9RPEXr6+zyuEgJwISghlJEBTmJudQ9nyc5xTrJznJNoncoSoUks0T7ZMcMat7vB7W5wlgDnFohw5ElNVVBC03cqBDh3IBwHwl0PzjkAFaAaCDVA9QCoFoTqK4LiL9lgBCsXqYHS5VpW2beKv3ANVfTojksCCuGoaQfmOood3F7/pW2Sgr93XrUaSjT4cwOVu2MfQ630DCWiGNLhuQtR8m5HCDuEzbsIngzOotsFlHWAE//ncCb/sz/9kiWFG5ZzVYb5O57KLBmuZT31s+zotiNZdNtRdk9j0I63QbCYZBxSFVTzQzUKQH2FUHy5IcXI3aro2U1Uy95O9ewmqvhDoGqCUjVBiGIJQm0ZHQEy5WB+GYVwTXDmd+xYmWNFapxkdBgzIzVOIjTGjrXDirWCxULgdhzcAYhqQPEVQMuugL9gdIuRP/pNPafmQy172EKqGpG+z1AIRwc8oLgX92Pwh+hVQ3bjuae4kYMAdjvbyz/HAbkrn/FzRsuD73/Kf5JD+Klo6u7epCTuDKE8lgFOpTZMX8MfpNy4M3xg1+yfQBAheUWZwGsK0NvRAThWpMbs2nRisn3lhcmOHyewnkbA6QZRCFR/EfRgJbRgdYOaXbVAzSr9TtFz6qjmD4EqlnDsAOd2gNuxMm73VHArVubY0SrBEkXcipc4LF4i7GSAOzYEtyGE464PASEEhGogig9QAm1U83Uqmj+k6Dn1ii93q2rk1FE90KJq/hAhhIPbAc4ShSwRmmR1bz8wGd4yy+qugxVtgW12A1SDHhgGf8FY+Ir2esxXOOEFPadyUe9AiKueI+wdQfRj6gPgBENxDEMlL/8voodeTmAI+2ioTuOnOqgdIo6+DmGw0uFOw7WfiNTv2s1l3MqQieE7bqbBgNEhEY9Sxw4ooYRhQKpyBujEuUoVNdn79O8anQitOj/evOQ6q2sNnEQLHNuC4i+Gv3g8sorHfWXkjZqrZZV8T6gR5k6iiCU6Jtix1mks2TGeJ0KTWDKksUQHnGQXHCsCweLgLAnhmBCcA8IBBJehOecQgkNwAQksu187DJxZcJgF23ZTCAAcCoiigSoGiOIHNXKgZxXCCJbCyBuOrPwRIV9e1QIjWLlI9edvoKoeFSxeYsdaZiQ6N56cbF87Jt6xDY4dhWbkQssdg6zyvV/PKpnysJ5T9UVvB8F8Hj6yYzLRt4ehnz4B7LzbYCh7bYeDqw/o+38RWf4veT69iN5exO85hMzKASBrwrtcSfg/vKldjjIGYu79lGvrQ+bp3y/JKEMIQTOdgBBcTbSvOj/a+OVf481LC8xoAzRNg7+wBlmlU1r8RZOe1gLlS0H1qGP1VNix5n2saN3hVmTbOLu7ASzeAscMg/MECCFQqAooOqjiA1F8oGoAVA+C6kEQNQhFD4KogRBRfJ1QjAihLnAIxSKE2vCqFI5jMBlBFDh2Mp+Z3QUsGQYzu+EkQrATYfBkJ6x4F2wzAmZ2gzMHBICqUSh6DtSsYvjyqpFVWAt/8fhYoHjC877cYV+qelabYD0VZqTu8J7WlXNirT/A7mmFoubBKNoLOdWH3pVVNvVBqgVaUmU44agehtAXe0j1GmQyR3vhOQDBjmnFjpWUnaeqQ92Pme/tr/qwu6nC7jQ57ewo7TfK6q/sOJjB7E64vyt4w0/9fQOWcXYxehkIhR447OzbKcnVvk6A2/GS7oav7ghv++TCePM3cKwwsgprkFt9sBms3OcuI7f6EyEENSP1sxId685MtK0aZ3ZtghVrhrCjIGCgqgqqBqD6i6AGyqFmV0HLHrZdDZQvVf0l31M9bzNRs9qomtVGFCNMqB6Vhu+G415Z0tsRhHAim4m48EC8dOgOAq/xSkA4doA7VpCzZIFj91Q4yXCtFWubYnU3HmR1142zurfBDG+FGd0OO9YOOxkFdwBF06EFSuErqEFOxV7IrZy2IlAy6Rk9u3Q5nJ6KeNvqc7vrv5odb10N4TBoBROQN/KYl7KrDrqB6jn16SoG80lgtR/sYAeAVlCRkaL97GnBQCnmTz0Qf6aoYyCb6/X/fvb2oCnDTqODgZD9fhZnVyKNn5WeOZhDca8/VRPP4MFnLuag9WfXuLzQlnNHJ1SxvOt37HhJpG7BPzrWz53T0/Q1FFVBbtU0FIw8bGF22V6PEi17u9XdMiPWtur8npYVE+Jtq2BH6yGsMAABxciFnjMcev4o+ArGwJc/5l01u/oT1V+yQtFz6oji6wJRTHk/jiEdEfODO4aAZ/zp0pd74wpAnHR50FsLobjfc9JG595jRmmSUMUEUSwZZWgxr/ohwFVux8pYMlxrRZv3SXZuPCUe+nGfWNtqxNvXIdldD540QShAs/LgLxyPvGHTUTBi/4W5FVMeJr5Aix2pOzxS99UtPU3LwJNxGAXjkDPy6CcDww66gar+jvQedTEH/LQ+lp8DfN4VivH/FdV/d3/v/wRU/D9BRod4k7viyPrG/INtIq/JyQMHBQSlNB0NdDcsvrVl1au3hbd9BlVxkFe9P4rGHvNuTsXkJwW4Gm/feHK4fsmc7oavkQyth5MMgVBA8xfCXzAKWaV7wle0xwZf4cTn9OCIj6iRt5lQLQbBNQjmE9wxAMeQ+bbHo5CnvKvBwAmltuCO4XDHIIQ4lCqWDKHls3G4G8VQyqjn3EA4IdQWQigOd3RKKBMu+KkQykS/Ndk0N4IQxSJUixFFixGqxQDCuWPmskTHhGR469Gx1u8v6WleWhRp/A7x0GaweBKKCvjyK5FTORX5NQcjb8TB1/nyypc6sZYZ0Yav7og2fGVYiQj8xfsgd/TJVwfKp983UNTQf3k3A2DuBxf4X+IAA/ET+j1gBiw/79o1Dtn4MzCyjOYm/pPCnJ+KMQz54ncSdfxcedUuXDkVnKuZ0UAy0nhQ66qXF7ategUsEUL+iL1RtseJy/KGzbiHC6FEm1Ze2LXli1mR7d8i0bEB3IpANXLgLxyLYMUMBCqmr84qnvykkVs9XzFytwKEC8cOCG4FJZlIKCDEAdJ8BEIo80J9IgTl4KpCtRhRtZhjWUFF16MgRgSwAywZHUaIYoEoJqWUEdXXCRAOnihybCsoP5c4IEKhhDhEy6kHmA9QLPn+ngoX6OMgxKGUMtu2gkJwjVI1QQm1Aa6lIxPveVFGqJqgqhEhVI8K4egs0TUm0bnx5O7GpTdE6hf6e7Z/g2TXdggOaIEAguV7oWj0YSgcc9RtRkH1Jyy87ciO9e/d0l2/FNBykVt73IaCsSedpPoL18oMzdHlggyRNZmZl/+vuDFD2av9AN0DSvgM4hgyO1Q9Jz+YveyQSuzMIQx2I5kflpli9O03IP+DisOgjEjsnESUCc4Mml8NBvBwRyeKanmf07nlswcalj1+eaThKwTzh6F88qkoGX/MuVTLboo2f39J+/qPTuza+iWSnVsAbkELFCG7bDJyhh+C4LAD7vUXT3hB9RWuIYRwwe2AcMxcwZkfgmsgxEmd+IQygNqECIVSaoMqlsOYTwihEAAOZz5VNSKxhBUMRyM1w8oqF21p2Hr0N6tWXK4qSvLkWYdfAiEo1YxIU1v75MffeP6jxpZGjKoYgUvPOm9aMCurjXOuEaqYpsX8j/33+bXdnR1aVjCImfseeOP0iROed2w7QChlBNSOW3YgGAw2AmoCwsx1LCsn5SwzKioCACWUSSfhGABxiKLFqOrrkg6C+azo9gOjzd9d3rn5k+O7t3yKePt6cAbo2dnIrdoHReOOSxSOOfwSNZC/sadxyZ9Ca94+ygw3IbviQBRMPHOOv2jCC73KuX0cw4CqVf/XUexP5M3sjEuxi+HLjqS8/0sewlBSiaHoKAzJ6+8G7XhgcbV0ROCBhNwxc5tX/vfz7Uv/NcWMNqBw9EyMmPHrl7LKJj2dDNUd3rL2o+s6N36MWNtKOJYFLZCDnMp9kFt7tJ0/4pA/ZhWOfVXRspuEW8cXjh0AhCKpw5RlhuKUEi6EDPEppYw5gkYTyXzLNPNKiwrXOMwKaroRmfvpx0/c/+K/jw9FQrj1t9d8dvrsE05paGrab86fLp937W8ueenYQw672E72VHDuGKq/YN1f//0P85Zbrsezj7+44jcnnrGvlQjXgiiW7svb/JsbLxE/blyH9x5+cd9n3nzh63e//BSLX/pAsxORGhBBVc0fevG9N+e98cWHM4YXV+DXR59w+/Q99nrUsc1cShWLC65SSriiZ28HFAsimW8l4iVU8QzVpYqDqxSUQdViiuoPAYRbsdCknubvLg9v/vDcjo0fIda2DnAAf2EpCsfORsnEk97MqZzyLyfRMb5j7bsPR+oXQc8ZjoLxZ90THH7IH/tzDL32Xj+GkMKNBgvbf0pZPeN37o4j2KES4u5zWYkRIDvhZmRiYQPbBIH6c4XgQ6kODFWEpBcPIqPxoi/g2a8zEK4yTwpRH4pnJp4KkESme/087QiIQhlLhmvrlz6xqfG7p0Gog+q9TsOwqb+4lOqBltCmL/+64YvHfxXa9DmsSA/0LCC3ahqKx52AwlFH3Rgonvgs1QItgltBx04UsWTHeEC2/ApCmRCCK0izBmUPhBaLmVZQUdSE359Tx+xY2QvvvPr5k6+9OOa+62+7q6KkZAUHCdiWmXvcYcf++qOvv+h+7JkPYDl2EISyQJYWm77HFBw786izHStaRahiQQiqUMpKcvIbVJ9WlRvI3goolhCAphBuJiI18xctRHVZGbL8auKG312jjBg27AvHjpURqphcOAZRCJ8yfsKzc669YMbhhx6D0SPHveIwK0ioYnEIqvn8IWYz/+Lvvr45EYuXjKkZ+X7VsBEfsWS0ynueINQGFFMIroFZQWYnCwBA0Xyd+bWHXVYw6qgLhh3YtlekYcktXevnnti5cR4aFj2D7cueOSW3asYppZNOQ8mE0+aUTJkTimz99OHQ9/df2/rtg9cWTpwzN3/sSSeBKFaaFZkmfqUrJ4NEwX1CePFTyT8/MSXp5/q423+T6ksX/dhjX7WkwdN70dsh7Fb+Tyn3PNSuGv8QV2KHNCQzXRlMB6G3HBrp3cHXi+3oCYRIwM3Dy7hwdEqlI7DjHeO3fPXQmoblT8OfFcSYmRfHyiYe90sW6xxb/93rD29fOReRxh/BGRAoKsHw/U9DycTTXsofccAtmi9vs3DMXM7iJSzRMQGE2iCUCcg8T6VqghpZbYCgdqK7mlC381HRo8+9/fqn/3j+8QlZfh8ev/W+K6ZO2OvBX5940gmLvl2yrrS4ZAWIY8jXAyrh6i0X/eGwNz9599M/P/T3GWccebLv+/UbTgsafgCEM8Z8iqIm4YbvDmMGYwy24wS8NWLMDmiGr/PUmYfjXw88gD1OOvSHv1x+/cqzTzprTzvZNVpGL4QDlG1rbJipxBkOn74/8nML15rxzrGUCqrpRnjl2jVzzrvqkgeyiwvx29PmLPnvx+9fOHJYFa7/7eU5thkrk89GKEQIqmhqgllmLgdxKFWTEFxzzO7hQnBNUX1dRWOPO7No7PE80bX5+K5NHz4dWvN6MFq/CJGty9Cw+KHni8Yfj/IpZ91Wc9wJc6NbP7+/5funTuxY/awo2uOcN/PGnHgqIWpSsiFlT0jf3HmHlv++xrW76UL6FO/7/UGBw4Hy+12JVMhu/lz9KdWBlIfa1bSBcxX9tPvuspfsx2vuNJXAgNJiLhNNdu2BqhYlapKZ3cO3Lvxn3bavn4Q/vwh7Hn/z1uKxh10ab9t4ytp5d73T/OMHiLY1Q9WB/BEzULHXrxKl4044zV8w4mOAq47ZU8kSoUkg1CaEMqJoMfeEtqFpMcCImGaiaPWPP1wS6emumTV9+t3MtoIglHHB1V8ef8pRz733WsOCrz7EzItPeuCRa/561lkn/GrvUTU1+P7HHy6urR411+HhWoUqlpmMlZWXDv/s92dcgFtvvhFvfPLum4xx/6SRoz8CmF+eynA1EChTdSOBLNU9K7kKwTVCiEMFVx++7e68kqKy8N3PPYxzrr9g8paGbeK2S6/Ns5OxMqmyBdQ3NR7sJBmqKiqXSDFZQFEID0fCo068YM4D7V0hbHvxzf2LCiuWHD3z8ElV+++xKmj4t/z+nN+OMGPdwxWFMkIIr9/etN/wyuGfgRLOkvESpKxIMYVwdCcZHgUI6gtWLKnc+7K8sinnl3Q3LPlT2w/PX9Kx/l3Uffkomr9/5bbisUfdVjn9N8+OPvnf02KNX9/U/v1zp3Ssfl4U7nn+s3m1s89Jg48kpfk4VFR/t8qWoreOpJc29KLSezbRj85nSu+zb+Q9AEXgp6btpK/Ian9ip0PxggOF/Ts79dHXGfT13D8nfuGGWESQlKAH2SHF88pwahKOGdzy5X3Wgvv2rGtb+xqmnvynugMveuX0rNzypavm3vj+l4//4vwNnz2FZLQd5Xsei6lzXv1k7/M/qR6x/5VZRk7pdyzRNZolIjUS+FYTXi4rXBJQJJ4sWLH6x7MfevbR9rufeKD5w4Wf33/H4/+8vK65fbKi+UNCAA5jfp/PHzpk6r64/pKbUZSdjzm//fWMv/zzTjGudtz720OhGTI/lzk5pYrFWazs4l/86ojy8bW444n7Dl68YumMffbY83HBkvmEKBbJWHBfVqBT1XQIDgVwDCEEVfXspq3bm/b/bs2q82+57Hqy+Pl3rpg0eRoefP1ZdHaEJmmqYgnuGEJQu7G9tQQ5BkaUV39EiKNyh/mpFmj+dOniW7etWYMLfvkbFBVWLEn0tE8uyPaHaodV4V+vPF/kMEdXFMXiQlCqZ2//6vsVVx8656TOBUu+ukPRfJ2O4xi6P7tJ9wdaqOzytAlVE9yxgizRMUE4Zm7eiEP+OOak/xh7nvfFBSMOuxF6VgGavnsFK58/7ez1b/5uORdqcsTxj+1ZNu2X8zpXPnr21nd+JWLbF99KqGIRShmEo++oOjzAXtyFQ2vQ6FWIHSOEfj67l2BP38i7n+tLiQQBQ07J+7MxsXPV3SGkDAP0jg/lggZ0FPiZWGV9wy5JZ+ViB+FxQbnj6JQqFiGUNX73wjdf/HPPcMO3j2l7HHN15wGXvHWSL1i6fOUb17+6+N9nnrnly/8CBBhx8PnY+7ef3zn9N2/kle9xyrGAY9iJ0CTuWEFQxQJVLLincqYoNqHUfvvTD589aM5J9/79P4/l/f5X5+x/0++uJv++7d4TGLMDIF6+KyhAWUlRcdte4ycv+PyJuUdMnbovbvnbzfjzk/cfu62lKeiFwQBACeG2lSgqKalacO2Fl5o/LluKcDyKYZUj37ctK0iJ29Ho/unq6hzDmmPY3tJ8gBDEEYJwohiRrU0t+/3utuvv7Yl1jt1z3NQHa0urUZidh0B27lbOuUooQIiabIp0QisqQGlB/nrwRBEhggJqclNT42yar2LfqdMWCmEFNVUxw93RYe0sBlsTsBnzU0VNCDciG15W9tWC9z7CNffeeakjCIfi6/xw4cL7l69eeWHStoIpoyGSFEUI4Y4ZqWHJrjH+glFv18y6k+xxzmeH1c6+B77CWrStfgurXzj9VxveuOgHKNlNI098clrhuCNXN395020NH18srPDWowlVkyCUC+7ovdWfdjTEQXUQ+nzdN1cf1AZ2hb04lGh5F6P1/l5NJaA2cFlxMIOmNPPU+9lO8t02+l29+VQJkVBGFTXZufWrOxb96yCx7qM/zhi1/69xyKXvnZZTPPqtVW/f8vZX/znrlLpv3gZRNNTOvBj7XfTFpXue+oRWWL333dzuqWCJrjEQAKVqIt1z5dGfUyNQOEC4w+zA2af8Zs9jDjsSbeEWJJgd2LBlzVnfrlx+Ze2IMW+YiXAtIekTZsrEPR/+bu33M6uHVS789OW3Zlxw0aVY+e1XWLD0S9hmdJhCKZOIvaCUqgnHipVdcNpv9qwePQmHTNu7AaBMuIQkIQBV02LtoYZDmkPtgbPOOx/tHSF/KNQyQze0GGc9FeNrat6dNGo8bnvgnnU3//02YSUYXvv7o1cbuhZzuKCa7uvctG3jyR998SkI48jNDjQLx01JAOT4Ay2cA5WlVYs4F5RqenTz9saD2xsaMGpYNQwjq40xKwjBNcAOfPbVF9fuNXN/rNy0Eou/++Y6Tc9uaWpv2e+qu267p64lNAlETQg5UMhVWwJA1AQhislZoshOhCZp/vwNVftfQyae9fGMkcc8GPYVjkbLyrfw/XOnn7/p3auX67mj5o469Zkj/AWVqJt3zry2b+4RYMlcqqhJIRy1rxw/djEi2JX3kkGcTd9yfqbj2JmOJtkxmqC7amOpsuOu0ol/CqFoKMSgXc3ZhvZ6byKUe/oKKelmxdr2Wvv+jStaVr2B4XufhPGzrriEWfGSDQufuq3x+zeQ7IrAlxtE5bQ5GL7P784Nlk58TjjJfMeKlXtEIU9xaUCvn7pAwpnDfEZW7tZXPnjzo19edf7B5512NmA72NC4FfOffqPcpxHOJFHIVjUj0h6O1Pz1kXtW3H/TrZXghEMJtNz31APW7Q/+Q1vyxodnj6+tfdc2E0UkVeuXRr+lsWm//Jzsptzs7O2cc83tG6RetKQaWW2StOTozIqXEME1Aa4qihYjanZTd3fH+HB315jhFRVLQIljJxNFBJQpmh79dMlXd3y5dNGFdS2tOO3o4185duasSy0zXqLpkuMw/rD95v31xtvDl835bT4AXHzT5eLx+x/C62+8+smpR594ipnortZ1X2coHK7965MPLzxt9sm3H3jyIbecdcqv8fy9T5E7H/272GfPqY8cvv+sK6x45zhKFVOqRPfd1B4WICg4V6mixaieU2/FWqe2r3ppcdO3jxtm+3rogUIUT/4Fqva/9GyqKFbL0vteTnZsQ+GUK5/PHXXMb1L4gsdfGJSm+vMRmf5fUZl7gZOZJdGhMBWHrEHwE3kFu+tkBnx2/XRIEwJwx9E9PkH914/Xr59/W1VuaQ0mH3frU77ckhVbv3754c1LX0B3azP8QRXlk3+FEQdcflVe5dQHBUsUOXa8BCAOIRkqwf2kP7KE6d67yxwjIJwLrmq6EWlqbZ887riZ84O6gcWvvnPahq0bT9lzwtQHO7vDtaOHV38iHDtACNAdiw47/pILFp5z8pmbzznlzBnCsYKa4e/4btX3vxtWVr60KD9vM2fM71kJAeEcXNU0PSocrnLuGL05/4IKEA7u6FxIIhKlXj+EUAS4yjlXNVWPEoUyZllB7pYqhfs5qqF3A74ugHAzGa5V3Do4546u+bLaFny9+LZ7n3788l8dd8pX67ZtOvChxx/B1Zdchpt+d1m5bZq5AoSrvtyt733+4csr1q467dbfX0f2PHY/sXnLZqz5ZNEp9zz1+Ju3XXrFzPzsYKMHYqb6Kkgma7p3SibLxI5BFL1b0XPqk90Nh7SueGpBy7dPwow0IbtkFIbtfQFKppx1YKJ95YVNix88WwtWo/yAW/fVssuXeqAjIZT3OxUsk+3XD0loV2Z87E5l73/meLzyfmb7888d/g92YTsb4DKgBLVIlwVFHwfRu3ZMgFQ0kAYN3YfNYu3rf7Hq7UtejYfWYOLR1yVKJx9/Rue6z+9f9/lDtR1bV4IqQPH4o1E78/p7CmsOulE4Zq6MCFyFIaSvBTtIj3v9AhLNFxnX7lVXuBBU8wUbZp9/RuKLhQuw/rPFp1dVjX1tS92GU39z3eWvf/z065U6ZX5KFXP1hjVzftzWcMzEkWOfmzhq5LsQzO8wO6BnZW+Hw/yMMX/m705vVK4SeByOzAYnr6lLOqyM+ImnIoiM0JQQyoh3X4Q4EFxzuKNzLinOiqIm5TOR6yE4VzV/dlOsJzpsyfcrLu3ojkyYMXHygyOrR75vm93VBJRxIajuy9t820N/EzOnT3/kkH1nXfHAUw/0XHXXjcZZZ8zBniMn4poLLsk245EaxXNW8pHCKw9nRgh9dRJkquYYRDXCihZsjIfWnNX8zYPPd6z+L7jVg9wRB6Dq4Gteya7a566OFU/9ENn8KQr3+O0nueN+cUQqlaSSxzBQ5WFXjLDf/opBNEiRwfTErorN7mqkkPn5Q2Uq/i8blnapAWlIJSF37GgmZ4Gno4Jti+5PblnwF6N0wuGYeOQfr7bj0aoNCx65smnl2zDjDLnDJ2HkzJsWVkw6+QRCKWPJSA1czQBk9NinrtuLPrzQVXCVKr4uohhhzuIlEFwTqTZj+Yc5jm5kFax/7p0Xvz37gjlTfn/pVdh/r32WfPj5x/sV5JXgb9fdVKlRQQVnflVVTKjZTQBXHTteIjjXCATlXEYeqSaVjCYjeXJmSJQRL6KhjBDFlOKs1O69rjJC8NIO6US4JrijC8G1lMLTDvltBgjnGiznjq6pWoxo2U3SeSYKrWSiiFLKILiq6P7QW/M/fvaOx/957NsP/2f28IphXzY2Nx407Zez57U1t+CL597658H7HHizlegeTgllvRqpCGUEggr3/gfdS0JQLhxD0QLNVNWjkW2f37998d8vidZ9BsWXi+JJZ6LqwD+cwK2u0a2L7rqXqsUoPuDP09RA6XeCMx/cxql+9/9PTB12i5X7MzVj7WgzMnr9fyKhtgsVjH5m3GWczAMKq+6oVEyoYsXa1/9i5dsXv2p1b8Kex9+xMm/EvnfULXnm1c2Ln0a8vRVZ+Xmo2u9SVO932RQ9ULySJTvHyt+pWP1NG06P1CRcCKnyo+rBRlAtZke3HWmFN52o5499lep5myWHP/0ezrmqGNlNj//32Q1PvvFC2Qkzj8Z+e0x5esr4ca+UlIz4mLNYGeeODiEU2Q/gCa16PILMG6aMEDUBqiYIVSxKFBNuVOD2RuRxlijkLFEkHCvInXgJZ8kCqW8g+yaIFwkoepQoRlhRfV1E8YeI6g8pWlYbVfwhKHqUKGqCIF0FkZ9vBwRnfiEc3RWa5cSNjLxOSem43JPdfR7tXeHab1avvqiqrPzLPcdOfJaqRuSMy88Rn3+zGPULlldp1DEE93JdGR0INz0gih6lqj/E7VgZZ2YeqGKmOzkz//X2k9uxaeTUcztR2L7yuRXNS/9ZkAzXIbt0EqoOumpF3tjZ54RXPrcivO4DWjjtyleDtcefIQAK7qj9Nk3tpNloKD03/ZbxPSryz9gbNBTnQGSyOZTmpnRoNpTWzaHqx/0UTfqBr4NkTHGWTEMA2Lbk0ea1H95QVjX5CEw65k+/jXU0zPzxw7t/FdrwJYQASicdjzFH/uXinPI9H3esSI1w7AChaqJ3T4TMvUkG58SrUii+vM0AV+NNX98Uq//kFsBBVsVBj/lKpj7olRHTDkRuVi4E3VjfMHN09cj3NSO7CXB0sJ5Ky2I+RdVigFB6nfwuN59SabSEqkkhuMqdZAE3w7VOom0vq2f7gXa0fpYVbSiz461g8RBYsgvM6oHDkqn5tSI1O5ZAdskJ+Vd4P5MZjqAKKNVBFB+Img1qFEELlEPPGQ4jd8RCPWf4Z3p2xRItUPI9VbPa0mVcM5czM09w5iOu00qHw9JZqZqagBJogbCCVjJRpBn+0PwvP3vg61Wr5txy6TWGFe8ao1DFFJkpghCUKkaku3nFpVZ30375Iw6+Tssu+5azngpuJwsIVROZJDP5uzI6Cjnzgyim6svfmAitOavhqzufD697G1TVUTzpVAybed0pPN4+ueWru27T8/ZA8f635lHViMg2a8UaSsg+2Mn/s4/lG4Q/NFiz34D287PNZciUeNpZY9HP2IOebkrp3c0mOPNTRYuxZLj2h1fP29RZ/yX2OunWzuIxh122bfFzL25Z9CQSnR0IFFdg5KzbtlZNP3tPCK4yM1olT8EMhwbCBZEhVfr3OjohiqUYeZu5kygMb/n4ie4tH56iqRpyR5/0YFbFvneCqAnB4iUpEZV+7lkxfJ2OZeYxxnyUEJ4OgbkKzjVQNaGo/hBRjAggKLd7Kux46zQ7Wj8r2bX+dLNrXZkTawA3O8GdBLhQQZQAqJ4HNasUWlYJqK+oRfHlbVKM3K1UzW5SjWADVf0doFpMkqYUU1o/1yCYXzhmrsPiJY4VL5El1Y4JLB6axOKthhVthhVrhR1vB4u1gVkJgGjQsorhL6hFVslkZJVOmesvGveKL6fyK6oFGwFAUreTBVwwH3HLryIj7KcuxqOqRgRUMWVfQ+bm9lSdBCWgzGHJ/M4tC+/u2rrg8KzCUWbZ5F8cYQSHfcmt7uHcsXIIVUyvSzSDeOPiI4SDMz/VstpAqN3x4ysLmxf/fZLZtQFZ5ZMw/OAbFgRHzrqi/ev7fkg0r0bJQXed6yua9IysQhAO0B0mTe/uCf5zDmrJNPbBhiENJvH+86UMO8mndqabsOsL0/sdaY+XDkm7ti368/IX59wSLCzG9DP+cZdjxUtWzfvb+W1rF4AqQPmeZ2DU4befllU4+q3M9CAdFWWCVpmhJ6D6CtZzligMrZv7ZufG9w42gqUonnj6jVnl0+8lQlBudldLEFxyBDIGg/LU5vaamLwT0P1sqhgRqvo6QdQkZ/ESM9pwSLL9u8vjzV8fmOxYDZbsgKJoUHyF0HKqYeSN4XreqLe1wLAvVX/pcmrkbaaqP0SowgZ4GBDgqhBc60N/o5RQW4BwIYc3gEhZsj6pkqDcThSwZMd41r39wER469GJ0NoDk6E1iIXWIBltgnAEtEAZssv2Qm71waHcqv1v8xeOfY1qWW1wlZU4M/Nc0NLui0PI9XcjMuHNdHCrI65TUIxgAzMjNW1r5r7ZvuHTSdmle2D4jHOmaIGS7x2zc6x8jorVKzIThKdFXmQaofoK1ie7Np7ctOgvr4fXvQWq+lA85VxUHHjNtHj9Zw+0LHn4wILJFy/PnzRnerqLUmEpdgkGmL856AAe/G+bsXdXIfynzmX4KWDKrt7cQOoz6TyLq9SVM9/y5f3JtR/eZIw9+FyMmvm7c1tWvv/0hs8eQk/7dvgLSjHqiDs3VE0/e0/BzDxmJ4qIopikHweQmYsK4eiqTA20th/ffK9tzRszfTkjULbXWb/NLp38JHcShTxVidgx5xQZI9dIxmcChFPFiEhjIZzFm/fpaV52TU/D56fFW76FHWsG1QIwCsbAXzYDWcVTHjPyRs1V/SXfUy0QktOOQAVnKoRjuFoKKog36yFduE/LnaUrC3CdElWMMLPjJQSe8pKgHtVZQGouuO9yQBSLKIpJiBYjVGFeByFnZjAZbTw40b7mrOj2paf3NC5GtGUVrHgEvpzhyK0+CIVjZn+WW73/bUawchFAuGP3VAiWLJDrpliewApxLVl4lYUMXMnjHRCqJhUjd6ud6BzbuPz55R2bvgiUjj+qYdj0OdOJYoRZIlwro650ygeRdsKpaEH1h6BosY6VT//YvPivVclIC7KrDkDNUX+9Wff5Qw0f3/CYL38Syg69ywBRLMGZjxDV+tk0FgYb8fcTbW+gFKaXNoiX0joOVz1E/ud0CINVDgYSetwZ9tAnJkDaQxMIwXRC1SRnyfyVr53b2bZ+Hmb88p+r84dNfnLdR/94oOH7N8BtC8Vjj8KYY+49O7tk4nMs0TFeXo9bGhyEzaho/g6iZrV1bf3sgcblT1+u+/NROf3CC7JL93iKO8l8bvVUAtQmND1T0UPFRUbJkaRKSYJSRY9SF4U3ow2HdNd9cU/3lvdnxJqWQggL/sKxyBl+CLIqD/qnr3Dis6q/ZDUh0vCEY/kFZ/50ju7V5PtqIbpfkz5kntT/iSMgFA5qv7f0tflHTzvpJENVE4JzDSTtFPqpyFOvMiG4UFIRFVETRNFiVNFj3maz4qFJ0ebvf9e1+eNLOjd9jFjrGqiGD3nDD0ThuJO3FtTOusKXP/J9gHBu91Q4LFlA3KqIh9mk+RMAcbkHIjM9pFpMMXK3JrsbD6pf8tjCWOdmVE0/56mi0UddIOxYmcMSRSCKmbpvkblm6Wei+grWx1qXX7ntkz/eG932JYy84Rh+6PVbC8cff3rLF3ctM7uaUHH4A/trwYolsgqxkzF3/2OJtp8kWdCfQ+AOV1OtwIOcxD9HJLDTQare4vUjJtG7puvpGbpqwC5ekAjXHb7smePnqyrB3r988B4rHq798f07TonUfwtqGKg++DrUHHxDAYGgjtVTCepiBTs8NM9Zyc2iGHmbE50bTq1f+q/XmRlD5bTzb8mr2u8v3EkUOlasnLrtzOlN5kqAC2+2YdqxgBCu6MFGQrWYnWidGtm24N7OdW/OjDZ+BQKBQPk05NUeuz1YPesKX17tu4QqTABUsGRQcDuQrr54pbjMmjz619gmqSnQqa4677Ic7uiaHmx86dN/tW9u+7joT7+cS2yzezj1Kite6C76cj+QwfGQ6U/vkJlr7kQgm1ItRjV/l4wiuBoPbTgtvOWTf7WtfasgUrcEBBz5Iw5F6V5zlhTUzrpcC5R9K7iZ61jxEiG4mq5QeL0YvXkfqcqNw/xUk7yDaMsPF9UtffQxqgRQc8BlR/nzR3zsmF2j06KysmKRdm5e7s38qh5scOyeioaFf1nTuepZUEVFydRzUHnQ1TO6fnxtftfqt/LKDvn71Vnl0+/zwMbdRfexE1vbFQLTz1GJ+MkYwi5Rkwfo+f5psxGkrmF424J/fP/yGVcXjpqJPY6/dU7bjx/+Z+38v2tWpBXZZbUYPfuBl4rGHPtrx+waLdxZib2jaU8s1VUWRlqRueXH1z8Kb1tUXTrptFeLxx77a8HtgGNGq7zUQGTU8b1wOx3uys8lihZT9Owmwa1g9/Zl17aveumGzvXvgDsx5A4/EEXjT1+RU33oVXpO1ZeyA9sOcGbmCsH8hFAbGaW8Abv0etXqZb7cq0LUq4zrkrmomogmE0Vn3jZ60zknnIQzDnqSMKt7uIeop4zQxWdEhmJzyimkHJP8fSIj1PfWVvIYBCWE2lT1dXlzIBORusM7Nn78RNvKF2s6t3wJqgVRMflUVEw//7acYXvfDaImHat7uHCBQmRwQNDn3uS6C8o586u+YAOhRqR1zTuvtax+85Si0YcvLx1//BmEpCtnXp+JpychzwDJ4CRUTVI9e3to9UuLWxbdPo0l2pA78jBUH3Hnr63ItiObv/zb2UVTrnw3Z/TJJ/SiPO8Wb+b/UVm/v0nZnHP6vxZUHWiU2m5FIp7RCa564GHDN481bpp/beWYw29A5dQzTtj2xT/f2bboadhmDEXjjsa4Ex49yp83/DM70TGBEDXRr2Q2CKdGsAHcDjh2rEzm9Xo02dO8T7j+m+vKxp9wGtUDLSzZNdqr/XunSr9RjwtYUdXfQdWsNjvRMb5z/dtvN337+JhY60pkF49D8eRfI3/Miaf5C8a8BQDcMYOCmbmAUFJEqB2OFJdEkjmSPQN0S/3fvRiCdJQirzVNVOKc+VUt2PjIm7eK1xbdjmvPvgjHTHrY7/BkAUQfOrB0CkqqitRveYs4GV8Pkk56zoFwovg6qWpEASDWvu701lWvvty64lnEOrcgp2Iahu190dbSSSefoPqLVgsWK2N2Ml/W6D1uSKaWRSZOIFvZNX/BepbsGt286o15RSMPudbIqVjCHSsoW72z2oiiRx0zWpVaM89Zgqvggir+gvWxpqU3bP/8mjvizT/AVzweI46+9y7NH2zYPv/aR7JHnhQqnPL74jQTdBenQf2EE3+HyWI/Q4VjlyKEwabH/BTq80Bahv1RkjOBPkIIX//R9aLx239h2plPfJVbNvG5Ne/e/ERo7UcABcr3vgyjjrijgBBBHStWDqomgD7lQwhKqRbjwg701H91h5ZdsSSrZPKT3O6pkFiWmlD0QItjdlcL4ejIODnRT3QOIYVGqB5opoq/IxnefHzLd/95J7TyP3CsGHJHHYeSKec/nDv8oBsVRY/KSCBRKCCUFNqOPmkApPGTjI48IoSSXrhMebg0kk5SAGDaGXhpgxwio0cb2xoO+eUNe70/fIzAr06YjaNG/6dScdmEvbACCCWFiWTShkUG6Nqb5MK9h5vibGTMe8hcQCEcA4RwRfOHKNWjjCUKOzd/fn/j0kfmhNZ/gKzsQlTu8zuUTz3vKF/eiI8Fi5c4drwkM2LY8cBK80RA1aRqBBscK1oluIyeVC2rLdL0w0XJaMuMopEHX+/pLXjVDo8EBccOUF/eZhZv26vhk6u+Cm98H1qwEtWzbl2aM3yfuxrm/+Fto2AqSg+4jXgTukAo3x1J192KlAfC4HYTyOzlEH6O+udOJzMNcSTVYCPSQRRGwOnKN+fYXdsWYJ85L94LLpSVb/7hynDj9/BlF2HUUXevq5h23njHCtdK8pDUDEyDXxnOhlB76zvn1nWvfxOaLwdVRz/2Vd740452rO7hcMuGSPH5MwlG6c0vwFXBHUPVAs1E9XckOtf/ounrf77a/P3zULRsDNv7dyje8zezjbyajwHAsXrKPJJMujEG6U7MHWceKERkAGsZUm+ZOMEOp1Q6RXM8/UYQwqVCc079X565QPx33lPYb0Y1jjisBkeNeerY3KyqL7iTzPfuC64D8lIH0W/KkkFd9k7pDCZnKhzv9celTqfGvXMV3DGIoiYUPdhEAN4TWv+L5m8ef7Vx2eNgto1hM87HiIOuPN1fMPY1zuIl3I6XpNfQK+d6z9ULiV3JfHfGhGrkbm1a+crC1a//doZtJlAx+WRMPv2ZatmOvSOhCZz5ieoPAYI2fvGn7Z2rnoGiB1B5wNVm4eQzD9n+yXVfC5qDYYc9YAiiMAgupyn3Blb+byeM74ZDICDYgb20uwwpZMyF3ImhczK0aKS/UFMlVLEES+R/+/xsO9m5Ggdd/PHZVk/HhG9fOO/KcP338BfVYtKv3ri7Ytp541kiNEnmiG4tmvRZDMFVqgdaerZ/e3Vk7VvQg+XgTgIdPzxxIDLAK7KDpHcfx+XYAaroUc1ftDoZ2XbU+nfOF98+sserXRs/xIjD/tY57dK1Y4YdcquiBSsXMTNS7Zjdw2TW0Tt9SU8kktEAgaAEQiHgGnEViuWGdctybgMVAVeJ8CYop94ncQRkciqko+HcDqhqsHHpjwv+8en3zyK3gMBnGEgkI2iJfHs1iBYThGvy/QCBULzPAgSlrkMiQl6X/H39XYPb+0C46r5epnneiDxwDfB+D1cJAYgi2aEs2VVrJ8O1WQU1H44+5j6y3x827l8z6ya0rHoVX9077tV1b/9eWD2tU1V/0WpC1YTgju6izzSdGqXH1nnAnwyz7UDdVw/PgJNEdkEhWn58C5HG7y5X9aw2iSNl8kMAUDUhHDMXnPmHH/b37IoD/2SD22j84i6jedHDX1ce/teDKbVQ/+FvTXArQAhl6Bt5/0wSYKQfbYT+bLFfntCO39vB3nc04l2co7g7Pxe78FpPzUbSkBWLJSM1y545LKTQJPY+/8N9O7ctveGH134/OxnZhrxR+2HaOR+dUDDigFtYIjRJzjT0cul+TjMQLhwrqAZKVlAjB1a0GWbchlY4DoTI9GKHygPSfeQumGSrWUWrrZ62vTbNu0wsf3SvFzs3fYqRRz24fa+LV1UO2+fSQkXzdbJkuEYwMzfVWJT6LG8kvGtEQijgXIPgmnBPLNd4VNJrNJs0JgKhpAwLbmMSZAmNkMxuRqGkTmGimLFEvOT+l664GoIBClBQ5AMRBJvbPpglhBUkbuMTIRkcBvcaRcbvIrKaoEh8gWve/4l7bdKZcS3tKKTTIIKrhHOVpBiS7udAljsJUUxCqO1YiSI72TVa8+VvGDXrVnLANZtH1R75NzR89zwW/n3svI0f3SA4SxSp/sK10pBdp0N6R0pSiNv9mqpJf2ENkjGBWLgDir8AvpzypZzbgf4AQJIBwjpmdFjpjKt8lYfes4KqBlqW/gv1n9yxsOLgG48ygkE0fHBet3DMXFDqRSwYCrYw6KHcj7GLQd4n+vteP9AAyYx0ZeS3I4bwfzWGbZcIGm6noh1vn/zdc0f8ECiowqRfPL5/87cvLV7/8V1wrC4UjT0e4096copm5NQ5Vk+lPGnQawpwuqbNVY8yK7ijEz27Kbzxg+fblz1yvJ5fjcqDbzlM8xes444V7BsdCK+yAUDx5W9kya7Rjd88tG7bl3+HYeRg+EE3hkv2OmcPzQg2MjtWJrgdICQz1/UwEXfTCpmbC0KcdCTgvs7b1G4+L8lB6ff3D7hSJk/cTPaf/FcQanPuGKqat/n+l64RL8+/F3n5KrrjHMcevgdGVeeCWT04ctKDt5fm7vcXzqNVVBBHZBg0uOuk4On4kX4ivgwuRgb9O82BkMNnBAAKwrnL2ZBhvgeEumCtIA5SxBrHoFSPqnqgxYy37VW/+OEV2xbcDVXPwdhj/rq1fOrZexICsGR3NYgkmolUBcQFYQUgweLWqRs+/vP78XATag64eF7ZhON+6VgSTPaIWpIl6VlNmtQE7hhKVtGa7i3z/tMw/8qz7VgbCscfj+GH33xa27InX4+HGjD8mKfKqRpocdNVtiuIQr/j5jLTP+x8WMug6f8g4sa7Bir+3B1XfY2/72xF9xQmVLGsnpbpK144YlluxXiMO/7BGfVfPbps84L7wFkMZVPOxrhjHy4nEJSzZAFx9fpS5cNMlV3u6LLsZYSZJenFkGKfTd5cQ27HSwT3JMF6b3rBmV/Rgw1EURNtq15ZuOmjP+5jxUOoOuh6VO17xTjdX7CeWa4j8Pr4+0QZxAPoejEJM6Yye+AgvOGr6QYnz6FlTm/uVasmAIQn3EIcr31XUNmSrKoF679Y8e5/b3nipNN9fgrTchCLKTh+9mSMqc2GafZgdMlM7D/qHk3wngo5FYqr0gkKJdUKnemQMvkI8LoS3YqD6O0YZF7v9TL05jAIQu0UCapXW3V6MK1wDZKqRkTRstoS4W1Hbpp/y0fN3z6PwhHTMPLoe/6ZXzPzasfqqRCOmUeouxdSmhWSUyFJYb5Or+LhWD0VkoOjJhTNH2JmpAYkzXCES6H29gIXzK/5CtZFm5be0PDRxbfbkTrk1B6GmiNvu6BtxdP/jrU2YMRxzxUR1d/h4hd8MKcw1IbA/+1hDEqHZLT9UCAHxRP6d3sY0ON5/wqBTMHLtDNo2m/F84cuyx8+FeNOeGSPbV/cv2zLF/dD8CSG7XMpJpzwRDa4bOX1OhSJxwXIJKI4zKf68jazRGhS49J/JqQikZQ/41Z0GDe7hztmuBbcDqQfjrcBJKlI9RetjndsOO2HZ482V71y1j55I2Zi78vWHlt76J+JovlDdjJSA3A1tRHTYb7m5tyKlwK4E5cpSeXYMq8mcAw3DVA9jMBLBQQcQ4b/MmyXCL1QCPFSB/cz4U5zJoKCAkIwn6oGWupaNh//95cvPN0fFCCqgO0IwFEBTmBaFjQtB83hRWgLL/wboTn1gKN7sWWKUky89IGrRDg6SV2jo0M4unAl3bmXCrj3I4h774Krwr03ZOIOIpX6yOsXXIWcp6B4nZ8eziA481mJzrF6sHzpHr94juz9+0W3carj28dnXblu7sUOZ8kC1V+0WioguWSuFH5JOHesoJ0I1zpmdJhjRYcRyC5SO9Y2JbTmnddVX/5GQigjnqiOp9TkrgWhaoIlOscFK2bcU33c01foeSMR3vAxNn9ww7+Lp5x3bnZpNeo/ODckHDNXRju839Sc9Jcq7EQ4ZaBp033tsG/n407tlYAT4Y4/H0pEMFAL5WDzH91Tg+7Q+NQvYYNAuEeE15dg97RMX/7MrGUFI6ZgzHH37L/5k3sW1y/5NyhhGLb/Naid9WfNMSM1KbKRx+RLnUAescYxVF/R6kjDl39t/OZfN5RPPf+xvKoDbuVM1rXTpapeA11cChzzq768TQ6Ll9R9+Y+6bZ//Bdkl4zHquAcfKag5/PecW0HHipcQlxqbcaoraY39NKiXAv16lRdlTu4h+W46kY4SUtGEZ/D9VxNcKrYNN0UCVUwOgBI1kTQV69J/HN68ufVrGIYCLjjicQErnoPjjx6H6hEKNNUPOBGUBWtw8NinqhWFMiGsIPEUiIRjuMIpqjdTUhKQiCMN3rtXWe5MMym9cmpm6uBtTBevSJUvvddQJlKalX0iB6+EKbEWVTFytxICNH339I8b37tqjKIGMO6kh+cVTzj1GG5Hh8n0T7bCSxwl8/elezpAFLNp+VMbzGirv3bWLUUCjsGZmdu33IzMiNHI3ZroXP+L+vfPf9rsXIeckbNQc/TtF7Quffzf8XA3Rhz3Hz+InJiFoQoB7SaJKdPmdqea9/80ZSADcQ+4pKvaia7R3z09c0Nu+ViMO+mBfTd98tevty3+DyjhGDHzZow8+CYiuxQzWHIZNfJMJSHVV7C+efmjzZ2bPy8becTds/35Iz52kl2jM+clkDSdj3uag4QqlmLkbg03fHXHujcuuCnWvh4jD78Tww/6QwFVfRFmRqoJZJ7bCyMQMt8X6fCfpk44l+CTulaSfk0qNRAZDgIAIfJrl5Akp0B7X3uEIDkejaVGusvpULYQhFOav/HP/57jfPb9iwj4VSSSDIQSJEwByopx2omTUFCcgEI0EG5BVbqxR8XZmFh1HeG8Y7ykeDM/BPNLBWTHSFeW3HDcE68RfUkJKQ6Egz40Z4jM3DhFnHJkZYAy7qUNwh16SzMcC6G2hw8IIcFIze1nWP/+1Qubl7+KYXv/GmOOuWdfPbtkBUt0jUnpJfTHf3H3t2LkbW5c/tT68NYvxow75r49FF/2dseMlRHq6Vr04bJw5leMnLpkeOvRDfPOfTUZWovgiJmoOfLWS5oWPfiIbauonv0EEW5L8lCGw+yyyHCf6GFXcUCSwnR2oUrwfyEIKb034dxOFP7w8gkbgmWjMO7kh6bVfXH/1w1Ln4dCM51Bx3iPoJRCkDP+Ss0CylRf/sYtn1wvIg3flI076T+VvpzypSzZMSGzMSWVf3sPmtsB1chqI6reve2zP4nvHj3oJiNYjn2u/HFOzaE3EsGZ3zEj1Z46UapSIITiOQNk/pXlOQVcKhsDMtT2UgIhHAPCMeCGzW57shtOy++nQmrBVanA5OXyXBPpSgNNRTcC4Jz5FaVg/SOv3ex88u2LyAmosJgDhxMIQcAYoFAVnDhggsF2bFCqgiCI9W0voqXr04cozd0qwPxpwC1dISEkleKogKML4RiEcBXEvXbSqyyqCSErESRdmnTvJ11NSa2BcAwCR5fck1QFI0PCjWuEuBETpTYhimknu0ZrWUWr9/zlf8le57z6Sfu6eVjyz6lfd26c/5jqL1qNDFA48yAgGVbBEqFJw6adP7Z0j1+8umbu71YlI9sPVH059V5naor96X0IVRPM7K725Y38oOrof8/R80YisvkzbP3kzkcqDrzytxQ92P75dUIK7fZRuxogTRCDVBj6KyNmpvI7LUFiR4l2MZQIYbCwY7dVY/sMXUUKCc4E3Qj//uUTHErjmHzGC/s2LH78661fPgRwE8MOuBYjD7mVZA5KJf3JmwkJHoJQe+N7l4b0YCVqZt1OHCtSIwZpSPE0EVVf4dpY++pz1r1x3tPdjctQO/vvqDrgGkVwrnIrWgW3pElSp7gXLns8gQwwMMNBpMPVNPNPLoRXSfCUmuVrvMgg8/PSw0T6sKQIZUjpJSqmwx1DVSuWvDr/0eYHXr2kLCdbOgNOAcYATSWIxjj8ahVmH1MJRe1CQSAP2Vk6BDNBlTiCWiFmTXz2CJ9esI47sbJUCZHbgbRzSkcHEGlSUhq/kdGByCwDegKmqQ1LmcikPhPChZARDxEu2xKEC2/GRIb8vcgEHoU3f0Iomi93azLavM+6ub/7um3VXNQedhNGHv6nPCG4yq14SerETzEpMxB8xw5oWcUrw/WL/rx1wV9vGXXknZcEy/Z4SrZTq8kd+0kIF9wOKEbu1nj7ygvr3zv3/mR0OwrHn4DhB112xbYPb3zAKDsU5ftfR1JdkjvMGB1a1W0o3KDdUTgnhHDl1ltvJYNECGKQEEUQQsSuhCTuG0VfrNENvwiEUAhV7B/nnset7s2Y8suXD2v+7sUvN31+PyCSGLbP5ag99HaFJTvHSWcgr8PFIglxYUTZsRZodex46Zo3L9yWM2y/UPVB1wWcZOdYIYRCiGK7D9TDHgkBEULIFEE18je2fP/0jyufP/FCxcjB5LM/uKpk4mmzHTNaxbmd7W2kjAhA8SIAQkBcUEyBECqBkOi8LBkqIEIhgusSIHR5BEQogFDh1u0BoRDCNUJS4JsmP8c9JSFUFzBUAaEKAnlqEyLgSsM73PGpavHKL5a9/+Lfnjt370AAsGxJqHWIgIAKQTlMBvjUIpSWajBUguzsLDDHRtKMwa9ngfF29MQ2/6ay8Lh7QOxsgOsgQiFwDAGup8BLgIAIRQiuS/6BUNPEKneN3Psk8nQiMiISqstXU92I1X0uQpFF/BSOQgmBB+wRIkDldaS2F03P6JMt7Y4dL9F8wcbyvc66XgsWXrnhvRt9XVu+uL5o9OFf6MHyZdyOlae6RtMpg5DTtRTbsXsqA0VjX88u22P75k9ufiy7eHzIl1/zEbdjFa6QjpKyASEUEMUWLFFs5NZ86CubascaPj801rwCnFmzqw684ubmpQ/PAjFmZ5Xt9RiEY/Tmo/RvS/3ZmACobPMVNNOeMqTgxaCEpNTLd/hsMqhD2P2wXy6s9y8GIR0Jr/osHJ1Q1dz0yQ2ia+s8zPjN3BO6Ni+4b9P8O4rhxFE29XyMOuJuv2NGRgJEEEIdkpLeJALugxTC0VU9uN2Od0xY8+a535bu8cuFldPOm2An2ieDKDbk+7yahiDu+wVnflXPbhYA2fjBZd2bP7yleNh+v8PEM14p9+UN/8xJhkeBqlLIU0YAhHjVg8zNK7xNLx2BFyZnkHkUt3qgI+Uk3FAYnqgJV1OOAUKVkofuyeyVJyXPlKdwCZpi1ZlccE1VCzb8uGX1eX96/JQrFT0JxgksW0DVCagmQKkCiynoiTnIpkXYY2Ix8vIBXddh2jYIEQhmGSBER3d8FcDJNaX5h9zARVSqIINlEZG6Hrc86hgkVZJ0nUTGfXuOwWVY6u5aKSmD90qyaWdNCYTqPi4lDb722tA0vQ9S8pDyO4Q6grMAd5KF+SMOua5owtGs+dv/zGpc9NCvs4dNqcwunfxvzmJlcj/JvymAUYAQqljc6qn05w3/LDhs2pptn97yb3/h6Ii/YOT73I5VgCo2Ee6zIITLaVuKza14mS9/9NtGwajK6JYPp0Ybv4fiy5lVuc95D9Z/dsupvvxxeUZ+7fsQXHNB0n6NnghB0I/99JpX0/vnQ7blgezyZ3MImcbf998M70XcMEn0Rzza/t1T67cvvbdw+m/eviIZ3nrMhg+uP1TYERRNPA2jj34wT9jxMvlZ1HEJLCLNQiNcCMdQtOwms6dlxpo3z11Qte8VL5VMPOV4OxGaRBS9p6/DTIWnnPk1f8E6s7th5uqXjl/eueljTPjFCwurD/zjCMHtbIcliqiixdxT0K0QCBXuaSjPZu9roUKkyoC6EEL1ogPXgeiECLdc5xkK14g8bVVCPCMQSioPd09lNyKQBkThznSUDERvUwpQpihZ7a2d0arrHjzp5SRvgiAKLEvA4QSqAlBKwYUDyv3oiTEUZBdi5FgFquaAUBUJMwrOk1CpA5slASiIxL5FUK8dnRcc/5LgsXKSvhbpFAgIBPMLCJUIGbmk/nrgp+AacaMJwR2DSAxA8QBU7/5kECDUtGMQCiHwNAuEu4doKh7wFDJSsg+pSAMg1AGhjmPFS7MKa9+rmH7OC/HQmsu2zLtxqhrIuy6/ZtZVwjHzPewqLT/spmxUsR07XmYEy5cGK6d/17jg1qf8hWPbfPkj5nM7XgZCHZJ6HxGuwrTDrViFv3jyU4o//9SerfNLurd/j0DpxJqiCcd8te3jG8/KHXHYajWreLV0CpT3a/QZ9uOm732mDZCftYtaeuB0fzz6q23uypjpoeU2fXImIZ1BuG7h39bPu3rMpJMfeR/C0de+c92ZVk87cqpnofaoB0YKx8yV9X2Ps+A2raTyN+ZTtECLFWvba8P7l82vPui6x4rGHvtrlmifTDO4CTsANoL5VX/R6q4tnz2w/LEZ7zvJKKZd9M1vS/c48xCWDNcKzlVKFFPKgacpw72AMOEBhVylcBF4OAaEoxMwP4VjyO8xP5HAm+7xDSiYH2A+CFnDh2A+wNHd9xuAYwg4upR5Z/7UX+Ho3hQjr+fAjRe5ZRuRO546d2FbZAN0XYPDOJhN4DDA4QLcPXg0XwL+LIr83CJQqiLBEuhJhNEVjgKcglA/QHxIWgwOYfh2y/Wn9MQbZlIlq01AGhAhbnnRJUyl+Aipv8wniB2AYH5kgI9EeGvE/BJgZX4imF+mEcwHznzgzE+EY7jf1wHHENz7DBd8lOVQlyzFtRQukSrZyrWhihZzkt3VVPF1TjrzVVJ7zJ3Y8PZV/vVzfyeoaoSpokfBHZ1kKip5hCuqxZxk93B//sj3q4+4+5T6hXc+HGtdfa5i5G6FcAzR52yWk+y1mJMITSicdM6exXtfDcGSqFvwjxICyir3OQtb3j3vdY8MBcG90jQdiAeUqWw0KLV5V/lBfejQGQbfPx+B/IQJtf19X2RepJCaeMlI3eErXz39urGHXY9g6YQX1s79wz2JrjoYJRMx6thH96eKmhCOHRBwVYmQHqvuSXorqr/DToZrN3xw+YKq/f9wb0HtEb+zE217EarF0AdFlpiFJ7BZtLrx64c7lj9xxCXBEYdirwuXjAoUT3qaJbpGS0Vi7/5dQpBIsfaol9NnEoe44BoIV10DN9KGnvq/QbzvwzEEmF8I6SzSfx0jw6gMIlyHIqSBuZGDm0KkHpQjqb3FKx9540/bV235BIGAhkSSuetOZOVBESCUgKoKqCJgWQwUPnRFYoiZUWzb3gqfmo3S4jJQqgFQwMBg2hw91lYs33Ljs5zrUUIoE4QyQd3yn1cNSVU7XEJSqnLi3ZNQIOyAdIKeI0zds0HAfEQwP8lwoi7hyXOQ0pkIj9TkGMhopOpdteBqr/ItUROC2wE7GampPuhGssdvXp/XtPzfWPnCySHHThYoelab4I4uvDIvSYuuEKomnWR4lC+3Zt7wQ2+f0/jlHY+Z4W1HKnr2dnBHT2/3DCo3URNOsnN06b7X+PMn/gp2rA0bP7zl2JzK6f/MGTYBW967eLuM8tKVh1TxYqgTovu0P+9mx1Tqmukucap38qFpwyODdlQRl18LANwxc79/6ZT5JWOPQOWMOQeuf//Gl6PNP8CXW4Fxxz1+iREoWs1ZMj8N5GXchFu/p4qacBwruOnja5dVzLj4qfwRM6+RkYEeFTuUVqQDIVRNKEZO3aZ5V4vVr19WMGLWjZh85uuEqkaYWdEqomqxlDqRcE+l1OQiF4BKgYpcJSJVUlPBHUOI1EmmpU915iNgfvnXMdzIwPDq+xDM76L3GWVIL2LwPksObpEMQll7ByGcC8dQ1dLl8795bf7chf9ETlCBZTuyN4AKKIoAVSgYAxyHgVkKEnEFLAlYpo1uqxuNoU741AKUl+XB5hxxK4qeZBfiSQtJMwldK0NTeB42bH9yE6FFq0HcyUaEMumk0t2X6XRHUJJybhJfENyNGLwoAY4B7ujgzCfTDs85ODoRjk6EjKZIOrLQUw5Dsh41pLopU2VLFV6HqEgzOOVQG2qzRNfokomnHjPt4sXXxpq/w8qnDl1l9bRNUXw59eDML+DOkfDozhAUVE04ZnhUoHjcK5UHXHd10xe3vsmS4Vqq+rq8cqLXf0JSjWGECxYvGTbr7qrsqoPQ07oOGz7885WV+114rRPfiu1f3iUIVZMQjg6pl5lBwBq63Q10eFM6gJLTAA2HdGfh/5CGpuzQ/DNAtJFum3PJR4q15u2LwgrlGHfcXQdvXXDPV+0bPoei+1B75D1vZpft+TgzIzVpKe0+xA2vbEe1WNPyJzeVTjzjlcLaoy6wE+2TvcigF/VaEC6Eo1NFj4KoydWvzklsW3gfJv3yqXWjjryTMCs6DG4zkiz7uYYOLyIQlEJQQlKnoJoR2utEnuB+b8NCOIZwIwN56rmnHTzjlwZPMh2C+1fW3+2A5zBSDkY4uqz9eyCkLMNRJdjQ2Na036NvXL1PIIsgnhSwmIDjeHQTAY1mwewhEK5TELYC2wRUjaKzw0GQjkRFeQ66Y93oDHcjbibg0B70xG1YlgBVNFCai9X1f0Mk9uNvKM2p94bHZFKtRYoPkWHwkJOrADtAZITg99Iq6fQ8J+GlDq6z9ByqkM6ApKIFdy1STsExhJuSkLTzTLdap8FOWalQ9KiV6BodrJhx35SLl84GGFY9ddD8RPv6X6i+vE3gchJX5glK3PSBJTrHZZdPv69k+oX/bF1y9zKvE1dgxxSbgDIpAqsmhh/18AlG3ih0bl6E+i8fvWfMMbc81bL8MUQ2f/qQdAoDcBQG4yfsTH9kgJ8PBBzSXfkQMcBF9Mc27Fc+2pu36IKITd89+0PLqtex15lPXh368b2X65c+A8BG5X7XonDsiaeyRMeEXiE/Urp+6do8UUyWDNcWjp59buGoo89liY7xKWeQwTz0xq0pmj/EnWT+d08f09q2+i1MOe/Dp4ZNO288S0Zq5Ovk3ECC3ieN3Fxu+CvD/Yx5h5IoJMD84Cmj9hHB/FQwP8lIF7w0QgjmB1zDEMxHkHImBoQVlKi6YwB2QHgRBRFU9jDIzkd5XVpMioVmNz34yrWvdve0AoLCMgEzQeWRQyXoYhgGCM9CPCGgqABUC6pGkBcowrC8kSguItAUA4aeB0VRoSnZsCwOxjkMPR+U5IAqhQj3dOK7jTffJoTeLZ2BmzKQNAVbpgapFEgncHQQQcHN3JRDFDIiyMAS0lGRcAwZZXjRkZtyCMcggqvEcxYiIwKAJ+7q6TS4LeIk1RuhZY56o4oeZYlwjZFTtWCP87/cQ88bhnXPHPJ0vG3V+YovbzO4R8bKTHUFJURNsERoUnbVoVcFRx71dGTje69A9Ycg0sNRhNu1KlyHye1YuT+/ev7wox54Cko2Gr59FZ3blp0/ZvZ1bVvmXXypHW/byyO4DSlNz6Cq7w7GJwYgKFGRAWTsTP2V9LmIgZqcBPeMaMc/3HUGPW1rf/Xj3MsmTz3zXysdq7t63bw7K1kyhoKxJ6Jq/z8YzOwaLduGJXjoOI7OHEd3efOux3ZbUVV/hz9/5AfM6q5GRmrhOQ1BZHOPogVa7GSk5tsnjlgTbVqF6Rcvuqpw9FEX2MlwrZwNmBEeCsdwe8QpJa5OAbgqBPMLwbVMHMAzci+chZAIOsB86QhCUOlE5ElIPGNwDUGIDIxA2IF0euLqIAjmS2sxcBUumMeFoyu0+IcPv379o2/Wv4tAQIVpOQAomC0dIlUEDAPoMbvg9xchYRGYtgAHwCDgMI5ofDvaQx1o6+hEa0crHJGELXoQ6TFBkYVAIACLMdiWDYIC1LV9jq3Nb8wjtGi1dG5eV6lXiuSqvH9pzMLr0uRmHtLAYxpYzHC0gOsMhGNIB5uKCIyU40UKR9BAZCQnHYXHdnR/nkodMjgjyGgxV7SYY8XKFT2nbsKc+eXZVTOw5dlZDydaf7hY8ResE9wOpIbFkLQsHKiaYMmO8dnVM68ODNv/Nm7HyjyyW2/2o8tspFqMJcKjCkcddUHVITeBMxObPv8XjOzS5SUTj8C6uRevcIVV1N3CAjJIXgPaZf8jGHs5CpqJ+g+mi9jfzwYc2U4y5wNkQgpyobhjBb974fQXh884EwWjZ13+4zt/ujwe2Q5f8USMPvreGYIlilLMOzdn17PyNxpZ+RtlTuSN9fKcE1c5S+ZnzkLwhEgJKANnPkXLbrKTneO+e+KwZVa0BXv/ftEvcyqn/ZMlw7WeclHGRB/N6x9Inyxy0pHs7HMpushICbwcF44howtvI3snP/PLUhbzS1DNDghhB+Qp5BmF6zy4lQNh5srehAyQTmoPOiRVlxIKoXo03B2pefbd2yYZOoHNpaFL3g4BZwDnAFEIFJVB8yWQbwxHe7vktSgKwAVH0kwiGk2irqEFwgF0NQucAaHOBFRkAWoCPVYXIt0hWCwJf5Yf6xrurjatrtGEyDmU8GjEhHA3zE9jL4Qy6ejsAEk5ADdK8kDGzHUAIL+fAmZTBk7SlO2U2EoqYstIGyTgC3g6E2SHqpC7T6ia4CyZT4li1p4+Ny9QfRDqXzz8gWTrDxcpvrxNcOyAN71bZHQpEqImhR0vUbMK16SG26QcR9o2uEeVdp3IsP0vzymceBrMcAvWfvi32ZVTz7wbdgsav364gygunjBAWD9Q9N3L5nZ3ToOQaljoj8I4WOixK7+Qe80uSEugbZx/U7euA2OPvumIjR/duSBcvwxaIA/jjr3/n0agcK0c1EGZcLvPVCPQ8sa8t9558c0Xv05aVpBQN8fPnELkUXmJoBIrIFwQyoRgPkXNarPibXutePKwxSzZgxmXfHlCVtG4V+1kpIZQLebNZiApWS+3kchtyRUifeJ4XxM3n6dCIuOp00tw1UsDMja4iwcwvzQQmSpIzMEOQJi5qZ97UQZPFniORaSiAwmKCTcN4sLRKcnb/N/5jyxobq+DTlVwLn0i53IUG2MAYwREAYLZFI7ahmAeRUWwFp1dDMwCNGog0mMiaXLUVFYh4POhuakNDU1tsM0ALB5DU1sLFBJEVqAUDgccriIc3YKNdf+ZR2hOnSDS6FOzH7y6vsdQJIQTHisnYD4hqwku0GoHiJs6Edc5yAjNBVhFam3diMKNRtzqBEGqLOnhC7pn8CIjUiCZUm0QlIoUwUkeVFSxHMcKCs7V4ae9lucbti/qn5v1sNWx/nTFl7sV3lzHvvM7CGUSRM6MCNBLhl7TjQiXvBMpgMus4Mgj/naEv3A0OrZ8i61fPXndhCOveb9xyX0FPS2rz0njCWQHBYH+TvreTqr3xOhdqRgSQviOPdQ76bEe7Pvo5wLSF8hVStVk19bP72/67j+Ycvojd7WvnfdM3TcvQgiOmpk324UjD72KJSM1lCqm4FzlnKuKnt106V9u7D7j8gtmn3XBb6adc8NVPzBOuMMdnTnMxzlXidtwQgR6T4LhzKdoWW12snPc908dsYAzE9N/98VRvryaeY4ZqaaKmhAZff6p4SJuqclrrYUXCfTiF6TAMnl6QfIEUjVzL0eGdwoyH5xkgexz8ELhdGVBwHUOYD4IroFbQZmXu0pKSJfYvO5BRc2pa2zbcuwHix9HwBU74VymSKoBqFSHmQCYRWQXowb4fRpioh7DqvMwsmAaupoAVfih01yUFOUhK6ijJ+agrbMLGzd1I4dWobSoFGX5E5HtK4RhZMHnk9iCIxSsa3gcsXj9LEKzm4RUZWIp1mLqFKc2BPPDSeYDXANnfiGsoBcxSCfL/ELYAeK9z0kUpdMxz1nagdT8DC8tE8wnMnEaye9IRRQCji4kW1SmFchMHzKxB7d93rEDgnO18tQ3C3yV09Hyyuxn7Uj9LKoHWoRw9F5qVZkq2B5e7h6AQggKSnhPIpm/bOUPF2m+QIvjMD+hlDmOmevLHbaw9pj7XtE0P7Z8/RqirVtnj9z/V1j16oVPC8cKuodSH/MagKOQMV8hJUeAvq38Q+MU0QFRzD6aBkMiIw0g2uBJnztWdNjqt3575eiZl0HRfZ0bP/5HJTN7UDj2JFTve3kOS3aNlk1DhHPuGLq/YP1Dzz3aPmZETbRh0Zp95/zuIixcuRwElBlZhWsNf95mzZ9TJ/rt5XR0qhoRx46XrH72uK8ES2DKhQsOM3KHf8asaJUUMHFrzB4q7YFGqbDU7bITXvjpagHK8F1PVwdcA+fpU09uZjcc5nZApgF2wFNaFtwKQlhB4UUSXhmSWzkA8xG4qQPVoyCeYrFHRKJMEEEJyd365mdPPhFLdoEoFA4DhCP/Oo4DlRpgJuAwDkcQMFcMOC+oobFnOYxgD6aO2gtZ/gDiyR60trajrr4e0UQI3Yk4VFGB6upC5OXmw/Dlym5I1opYsgfhKINuFMNGOzY2Pv8IoXmbCOEqFL07U9cRcAxQNQEnUegZpstBSIOKqcqCHRBEMeW6eQ7Dq8y45Vg3lZDrI6MHglT3p+pFCMSL6qQ+pUpc0hLJaDQjfasPXtMVtwMUhFee/lYlzalC6+snvsPN7mqi+LrAHZ1kqEiTvqE9JZy7Qq2qnrv1u/Xrfn32TZffvqmh7nDdH2xwJNHNshNdYwrHHPfL8n0vg5U0sXL+/bR4xLR39SyCte//qZtQNel2V+5QGyD9lPpFf2l7H/yvb/Ww3zLlYNWFXU0PBixruOO4Nn74x4asnEIM2/uco9bPv/OeRLgOWYW1GDv77hMEN/M8NiHngur+nLrPFs9/9PJb/pjX0toULC8pX/q3K24+OGYncdJV5zZffvvV4qnXnln1wDOPhSKxeAlRFFN4WnyCq4SoSQFg7cunrbG6G7HnefNPM3KqFjhmd3WauZgGmlIIstfC7FYZiMsqlA7Ay3/TfAGZC7sOAI6eBsHcKCEVCbgVBSdRJNuGPcER9/TibokR0hCEYH44PRWEKBaonNwEopgAZRxaTFH8oca2Lcd+tuwF+HxEMhCJAFEEVEpgxhn8hh9E1WFzgUTMBHU0JJIC0R4TxFKxsX49wqjHiBGVoKoN07bQ2hrB5i2t6OnIwrQ9RiOOOkSiXYiZYdg8DoEkLFNAQS40NQs+I4D6lpeQTLRNIVSLyfq9TBdkdyO1AcrAY+VpTofEU7x0iggrKIQVlA1riumukSYdhhVMrQ2hjHArCM8ZeMzHjEoFSTkQ11F4pVCRKkeqJFUdysCIMg8vQplgyQJCtFjZL+buIcDR+vbpKwBBoajJXi3MpHcOb9vMr/t8XZqR3XTvUw86R55/+pVrN67FDf+483XTkniFnJilmI7ZNbp65vVj8mtmINa6Hes+f/z4PY+98rPtP7yAcP3yK6lMHTLSerHLbMTBBsb2B/wPmmNk/iLRF1AZYr1UuGOxOrd8fn/zqpewx8n33da68p3Xm1Z9CEEpRh1++5Ksgtp3HTtRBCpxA0oJTyRiZctWr7x43xl74667/4qjzzlJPPLCUwtnzzgIP6xZiYf+dR8u+P0FYxRVNQvyCtcw25M9c6cwaVltm+aetz3etAyTzv34Ul/BmLccFzMQGUKmKbpriu2WAqU0mQ7If9P17jQ+QFJhvTfF2a0siIwowQPNBPPJnNgKwomXQNGj3qlGOPODJwtSYqopHCFRJHiiEFSLZWo1CFAbJH/jvCVv3BNNhEEpheMAjsuhFS6NmcNGfrAMSROw4gSJJINCAkj0aIh2M/gMBa2tnWhqbgVjAgnbQlN7AvUbApg4Yi+UVwOF2SPgcIH2zmZ0hprQFYmCCRVZ2TpsloBt6WjvbMG25rlPgOTUpTQUiRYDKAP1h9JVFRdfcfUevLJkioSlGGE4sXIBOwCXkCSrClYOqJpIp1heydYrV3qcA4nRpGnR6RJlmpvgMU2lU0iXr1PlUvl/qpjCThZQI39D6S/ePcHqXIPQ/Mu3Ey17e+8SfIoUQylRE75A0eptjdsPOPbSs3quufMqWlVWhvlPz33k3ON/8cpfH/p7SDNy6mX6AnDuGKoeaBl77L13Gf5sbFsxH12N62ftceR5WPPu5fcLnsaO0rZIdnQLO8H8dlZ63CkPYWdgouj7YTuRYOOOmbvhg99fOXrmFaC6P7R5wQNBbpsomXgqyvc8YyZLdoynLrjnhWMKHOO6316e/cWL8wquufYGfPTOXNz1xD9xwelnP9m4YB355uMlN3/65kdPXnrWBZXcjpdQ6nYhCq4qvvyN2xfc1BNe8zrG/mruw9llU/7FkuEaKJ5hyQpCb/lzV7vPzU/BXWfglRNFxsb1lIOExxkgDiFupNAr5/VCWM8pWEE3ly6QEL+agDDz3M0tXwdARiFu74UTLwHRYpKHAAg4uqro0Z54rGzRD68hO1u2NAtQMJPAtgFKFRg+igjrQGlhBbitwWRAIsYQ7Y5DRQB+JR/MprCTgGUyhCNAQyvgxEpx+L5Hgfm3o7F5O4gmoBt+5GTlQtOz0LQd6OpS4fPrUFQdICpACLY2vQbuSKPwohlCiQPF1wWezBdEqkFLPgK1ibCCGemVDkXvBnEMON3DPU6G8Po8qN4tS5bJ/NR7UkCjHCgLbgU9LAIuppCK5twKkchgMQqRalGn6a4o76DwrEMxhRWt0vJq55WeMveW+LpXEF7yN1PxFWxMVUIAOFxQRfeHvli66PY/P3yXOPC8U9/84OO5mDR1X1x30VUNhx9w2O+POfzoc1vDnXhx7gvfaP68zY4AqCuskl990I3DDrgMjsWx5tNHUVKz70v+bIKtX96XkLoRmYSlXY8SduU1A4o17koPQ+/XkkxUTyVUseoX/i2sUYFhe587e/Mnf3vY7t6GnJIRGHX47ScJJucIep7ZEYI6nKuKoph2sqdCgZl3z3W35bz2/H8/KyosxFEXnXThxbdeIUIdoUmzDjziYiseqRHuOglmB1Rf4drQD//e1LboHtSe9PTK3JrDrkiVFpExDCU9C8AFlLgmvCaZ1GmfjgzccqNBUtwDFzDkdgBOogiUcHkKuhwCkSbbEMH84FZOCmcQjgHWUwmqR+GKlEogMVmQ0bxkCA+ME2pSEC3minVqIMGGb1Ytvq2pdQsoJbAdiSQ6NgHnAlTj8PsJBGHojLZgZMFk9PQIcEZhJzmi8S4I1UR+Tg6yDB/gAM1bY8h3JuKomfuhdFIjyorK4VPy0Braji119YjE2mA6UcRMAQgVlt0N24lC0SyoPorO7h/R3rnuTKJkN3mJtSBaTEqXu2VkwTXhleScjKqKcAwo/g7YkRq5DhnEJbeGDydZIJubUsCrXDNKGXi8BC4l3HXUerppyjGEl5qk+kGk8IwXCYqUwG2m0pXXD6zFeDJS5avY767C2f9eEl58G2Ib33hP8ResA3d0QQinINyxkwWTJ056+qV3X0dnWyv+9ZeH2755fn7pO/M/rDr/ut+JcLh9T80w4PcH22SDlmdniumY4dqRh1w7pmjkNPS0NWPDwqd+NemIq+ZtX/Yo4qGNJ/eexN3riKdkN9nFfasTGcSk3hWDgbgI/XqX/vTdSarESClRrETn5uO3L7ofY47682ed6z95pG31+6AKRc3MW9ZkFYyay1miSNaouSq4o+u+/I26v2A9IZRRdzafGQvXnnbsaUcteeXjY/eaMA3PvP1fjKwa/hmzeipkj4PU+1P8eZuj9Z/fX//+72qLD7wBRZPP3tNxIwNZJ05PQ/KaX1Lpgcd+S2EGqdBTl/x6j0yT2Xkn+QTgyQI4yXxBFSsVwmaUGkVKKs0l3hBHB++pADdzheIPSeVkt4HKsYKg1M7Ms4VwdChZbbJ/Q4sBWmzRyvf2AQGYrYBZALMA7hA4DiCEgGY4yMtW0NK5DX6fhrJgDdpCDmyLQqUUiWQc7dEO6FkKivPzsMfwQ1BRnos2exGiPRH0JDuRcGJImECuP4iebhNtoTCopsFv+BDusqDRAhh6LhQlC0nGUbf9vTmAO42KEA4l0EJkBcVlHTI/iBv6kxS9WYdiROAkCsF6KoRHefbWT/F1gXkVhzQHBLByQKkN1lNBvMjLTdMIMohMUqpOI8TjjHhRYFrdmQiuck/NytO7FBnRL1UT3IxUBcb/ambOPn9E18cXzbY61pxF9ewm2SFJuMPsQEF+0epn7rz/7pMPPx6XnHlBKWAHDp2xD64+94KrsnRq/+mi3x9xypHHn+RYPRWUpG2Kc0dXfcGG0Uf//UHV58PWFe8iEW6ZUTP9WKx778o3PTUqyashvZi/ol/yXzqiGOyA9/ocRH8pw1BqlP3hBH0FK72V9Mapb5n3h3fKJh2NYNXkJxsXPVwDlkD+qNkonfyr/VmycywUuYG4EFT1Zzfd88g/xFOvPLve4i5ICMKpakQSPR0TRlaN/OD6sy9e+Op9T7w+dvTkJ7ljBSmVi0W1rDa7p2m/+nfPujJ3zGxUzrxDY1Z0GKhiEpHmFaTzMU/wtDf9lRBBidu2DOHo4I4BkkkccsNS7p5I3ApCODqceAmEo8s0QG5M2cTjhrUQVHibVlhBAq4Jq2s0UbPapOF7JTXmR2rYCvODcJXwnkoQIywIQFV/qCvavuf6uoUwdEAIDnCACBU+ww/LgowUHJnKFxQp2BRZhtqysSjQy9GddGDbBNyiII6Czp4YSosrQsU1Dpp6vkHzNgvNTVHE7R7UNTcjHksgYYfQEzXRFeLgrAAjqstQXloFkCzE4xYsZkFVCTrCn4NZkRqq6N2gigXi6xIimQ8oJoRUgJbSYWauR2ICUSyoOXWwQ5MArhFZQdAhzDyo/g6ZKiSKUj0f4BoRzA/q64QTLwFPFHHeN41w28blIWMQrw9C9MIQVI+JSlJViTRFntAMbUoICiimsHqK8g+83TAq90fnh+c/LZxkgVROcnSqqAkr1l293/SDr58xea/Eoy8/3pxIWsHfnfHraRPGjJoLUFaSn7/BTkRqCEmnxoQQThU1aSfCowpHH3pV+dQ5sHsY1n36cNGwPY5/yoxuRtMPr80nVLFk9ULslFeQmd6TnbGKpSI63WUMYWdOIkPJgXrzFLo2z3803rQEIw+74eLmZc+/nOxYD39OMaoP/tO1yNC+cjhXNX/u1o8WfvrQkh++A3NsPyGEK4rMRzVNiymKYtqJ9sknzDzsshNmHnYZS3aOVahiSf647GnYPu+C+Yrux/Bjn54At5abEgbNmI+Qig5SG0SCex5GQFLU28xSlkdP9oAwjzTD/BBWDrhjwO6u9qTdwK0g8VB1VxE4g8dgyBKYmQfWUwk12CBRdk9xWFAJynENcA1ICCoItQFf54+bv/1DKNwEAgohOKgCUI1B1/wwk0AyAdhJCkUhCAQIcnKBH5o+x5TavVHuH4mObgdJG7BsAV8WQUd3e9GqLUthZAmAOIjHEmht7UGOPw+6KhDrcZA0LYTaKYLBIij+dhAlBtPqQiIZQzzJoBsqbGxBJLbtSJBgoyC+TknMsQOEKBYI4aBGJO0g3SqDWrgGTqIIjpnnOUTBkwXy9YFm2NEq+QysHOGBiGqgRVZsolUQjkG4HZCYT6oM7FYZmJ+k00PVe8aCeCCk6+A9dRXidUd6fSIZczGJrJbBYf68I5+cxs02dC24bgvRs7fLfUQ4VfVuKxmpufSsi4o//WZx2a8uveCHzQ3bjmKMOIQoJnMcwyMXccFVVXM7armgckBQT8Wow248KqekCl0N69D4w7zzJxx+WWjTp7cf7lixsvRA2wxawC72I/VLXc6w4yF1SvXrXQZ6L3EbmATzNX1xy8VVB1wIOxmubVn2PIRgKNnrbAQrZ/zDMaNVhFAmuKCKqsWiPZGaBUsXn/3yg49Xnf+L0w6d/+WnD9nMDghQuysSL9H9BesBauuqFrNtOWBFttIyv2Lkb2xf8tfOeN0CVB338rWKL38jZ2YekBkSuc6AZHLavVPCOzU8ANEDjDK6GbkMYYVHv3XBLZHJNxB2AHbXaAleei28XPVyWykbni5FEkJtWK1TQX1dRPGH0hvPDgiiJgDFhAfSCccQ8HcAanLNlqUzpF6cAoUSEEJgORYUKKBChZnkMJOAzQiEypFfqKO8imJj9COMqxyHkXmTEYlycCHATAHHZkBSQSLuoKWjB9vrTYh4FlTC0NMdQywaR2fYRk7OCJQX67ATDjhXYbMkYjEL8ZiAmVRgMQtd3d/NAQItQKCFwAp6sxol0KjFJAjrpnnU1ymorxNW61QQxUz1Mgg7AK1gHVjXmNTJ7zI8ieLrJBQgVmiSdPJeydGjQKdAX1+qxClcqrmrCO2pXIuMyoNweSjpmRn9SBK65Uglq3R1/pFPPBb/8WnE1rz4teIvXOO2L4OAq5Qn8/99y50HP3//A0dNHjfuFcEdg1DFks6Aq4quR+uaW6e99P77r6tGsIG5Y+g5SxZk5Vd/UnvY9W2EABsXP4usYNmy/NIybF7wj2bipta9OEKDzF7YnZ4IOljIQQbhRve9kFRu49KTO1a9sIyyMMqm/eb05qWPXuvEmuArHI3SvS872LGjw2QYKXneihZs/PuTD6/5ZsU3CEc6xxFFTVx/z19Ou/3h+zdQNavtjsf/ueql915drOqBFuYwv0cRFdwxVF/+hu5tHz/RvvAvKDv8gbas8hn3cau72lNFzigtKhn92bRPd5wnZCopsV4I6s1V9PoRUoaf3nCEp2vpEHYATrwEdqQGet7mVK6aot9yTc5TkNGF8OrndqQGeuUiUJcHT7gKUAbFiLhEJBsiUaSQ7O2Oo5h1bSvgz5LhrBBS8MSxAOZY8Ku5SFry+9wkYAkFjrCRk6MjK4djbeQTjK+twb7DD0a4FbCiUjylq91EpM2PwpwRGD2mHFpWDB1dLbCYiXDMQldXFoaVl8Ewogjow6GgAJqWB8MfgKEaMFQVYEBb6xJI7oEWA5L5hGoxEOJA8YfSoh9qAoQ4MMqXEidcC1hBqSsJEM780IpXSrA2VgbirT1XQbWYUP0hYbZMF+mITk93VXqgbkp5yW0bd2nN7oQsV4lJgotupJjGllKNQoqnfo0+lQeeDFf5hh1xWXCfG9D12ZVT7K5NJ1Itqw2c+SmhzGF2IDeQ3VScX7DOth3dm18huKCcOwah/tC369ZceNlfrt+vrmHz8bov0CIAgGoxluwaXTnt7D0LRx+Mno4wNiz8z+yxM3/7SdMPzyLZ1XAICGWiTwPUQGnBroKLA45yGxIPeocWaBc7IJQ5Vk9F8+K/TSrf/9JQom3dmdHN86GqCsqmX95iBCsXCWbmgQAOuKoZWW2r1674/ZuffojPFs7H9JOPnn/JLTdsv+GyPy699YobCxRFTVaUlfIvl329H1F8XQBxPE9LVV+nnegc1/TeBRfmjj8N+VMuqXTM7mEgGc5AuOPAM8RMKIQiKaYptSMlhRd4tWrO/OBmHrwRaRnaBERkhqdyE3Lhvh5cBeupgGPmwsjbDGHmCq8lWDCfi+bYqfcTLQYnXAuqd0PLqQMlHESPEiIoqK/Tk0cTsAOEGpFwtKeiuXUjiAPYpgNmyZZVXQMiiQgKc4ogGIFpAnGTQXADLJaDaDyG3DwD5VUqljbORdTswqzxswHHgN+fhbKKauQGS6CpXehO1MG2Ldg2QThqYvt2gsljDkBRcQyxHgcdXW3o6GqB4zAQJQmhcthMDn6JRlfCdqdYCXBNQE0QosUE8XUC0qhBBIWaUy+oPwSncxyIHpWlNTsg1Kw2qIEW2J3jpEP2lJa4Br1wDZJN+4GbeSkQUWRUfIRjiF4qTC4ZyevGFFwTjhVMOQE3ffGmZQlvdkS6zV5JNUGJDGEeqia4FSvK2eembK1wPDo+vvhN4Y57k7NACGccYFwolKoJzZ/Vphl6VNX0qKoaETMRK/vHc48d3NnZgqdff+V1RyimyGi8IooeHTHzpicNn466VZ/A6ukeXjXpYKz96JYFxFWJdmXGJVrH01HD7hAI013M4ANWFvo6hR3Cj9Tsw4wow+1qCy3/13Zd05FbO/Pq1iWPnMLjYQSG7Yeiyb/exzHDtd7IM0ooEw7zBwP+jgXPvDXj8fv/UxfuDuOJxx/GG5++s8+2prrDE/GO8Ws2rKd3XnX9FG5HhynUHcApuEq07JaWz65ZQXgMZUc+sL9gZsCb4OSBmum5DekZCW6IqHr5JXGR6BRekG7L9cFJ5sObiJRqVZZ0ZOJ2LWaEqzqElQNwFWbTfiCCQs/fmM6b3bZpqkflqmXMWzCb9odatgxETRCXrgxCGagWA6VMuOPZW0LN+0TCIaigYJYAd7eAbhAQjUFQG4V6NXoiAkRQJBJxmD1AdydFd6wHtsWQ49NQ370K9R2rMWvKNORmZ8WEbiKcrEOoK4JomKOtNY72LhtbtwjUFOyPYSO6kFvAUVpcCsPnh+0IWDwE0zFhMxUa0aARH2LRFsR6QpPkM6A2KOGCGhE3naSpeRhq6XJit8zwejOoV5nQy5bBatvL1X5QXTwmB0bpcpgtM8CiVTJqcwFbt8Ep9bXHA0n1MzB/Klrkbgoj1aFVt1dFk+3RnhSbO2pPeMpYfVBzV7pPCMmnyD/6qV9abd8i+v0jrdRXsF6C0DK6popidkXCo/7z3xeWrd+89ejG9q7RipFT9+qH77y5/MNPcdsVN+KGS64YqRI7oFKPmq4mmBmpKRx12KUlk06EHbOw7ot/jxk57dRXw/ULEGn87nJKKRPCUYU30GSgruOhChr1TRkySxOZacIOKUN/Gu+p9mlJ+WSJjvGdy/+FygOu2BCrX3xbsmEJFM1A0bTL5lEt0CIEV1MTgIWg3LED1RUVi4vzAi2//cWcMd+/98VpvzzvArw192Xs/YsjXz3qnF+vOeXwo14tyMvdymwzT/odK6j4CtZH17/8Rc/K51F29L/fVQIVywRLFoBQJkRG63WqfpuankQ9gorIpLKm8klXwCRTsMSJl4AAUBQTKYpx7xSCuOVJwpmPCCsHwjEQ23Is1LxNUAMt3imVYuhRfyjdX68m4IRrIQBoRatFiqbs6CC+LhDFFFAsgNqtnXVHWDaHqipQVQqbCRAKEEUgmE2wvasORXkVUJgPibhAokegI9wJYfoRaw8g1GHB5AyBXBWbQvWoa9iCgmzFrNu8HZpCILiCaASIRAQ2ryEYV3kwJk9X0dpRh4bGNrR01aGjuw2qroFZQFcHB+U+KNSCxSgskyERW3+6Nw6PEOKA6lECOyAdq6BQC9YDAFjnOBDF8ghXMCqWwOmplFUIl68grCB8FYvhdFfDap0qkKI8ezqUPpGhWpVKGby0jyomhBUEN/NESvjGMdJlz3QHZMbXiuyadb/OGA+IVHVATXIrVqYXjHs99+A7Ozu/us0w21afS41ggwd0M9vMLSiqWLxs7Zrac2++6tl///eZBTf+40/OjY/+YxotysXoquoV9U3bD7jzsYcbLEdKAbrt445gZl7NzD9e7c/NRmjzN4hs33Ba7fTjsXH+nx9It1aL3SIh9e17IH27Hft2RQ2ilDSw93HbXduXPbRGyy5GdvVBN3b98EINFVEEq2ciZ9QxcxxXDo24Y71Vw4gQQrhtWzk2s4LJWNeY2uoRH7/09yeU1x97dR6SDJUVFTh21vFnmIlYGVXUBCAoUX2dLLb9gK5PLzuwYNqFCI45+RRuRqqQGr+e0Y3mIcZyopKS7nJzdNn44lUcMoRNhR1IqSN5GAHrqXDz+rAsNXI1RYBJAZGS2iy4R1O2A0hsORa+YQtlyU0qChHhGCBqEkpWm0xZXPINa5kBteR7UDUBdzApqBEG0aOAYgKKFelunCx1ygWgSq0D7hAooFApgaJwtEQ3YdLI/RDpEmCWnOJioxuqrsJPSmCZChIJhkAAaIi0orU9UqDTLCS7ASsJhDo42hp8OGDCYRg5PgIlO4SxoyahpGg4CLKgEgPc7kJ3VxzhkAEqDDgOgaGoUClgJxpnAGoCRE0I+LokOAoQqkeFokehlS+F0zEhldoJx4CauxVEi4GFJsmGLsUErCD0smWgRoSY2w8AUZMePbmXMjXPwA4yu0IVf0hiEWZuOiJ0fyZS06tlOVK406fdWRMko7clpQLVyzZkyzS3YkXBPS4arpVMRsfn1/5b3pPXFEgZ4Xbg5osum33ftTfffduVfyLF+SVm4+ofcOE5F8CBwZ9/563n3/vyc7z0wXtvUy3Qwh3HAAhnZk9FbuXUB4fPOBewOTYtfpoOm3T086xnA7q2LfozcSts/ckUkkEihb5tB4K7DWOuvexW2bHfhgmiWI4Zru1a+RzKDrhiRU/j1zfFm74H0bNRMP2yZ4miWF6t3+GOrvpy6t78+IPnmkIdE1TdH4IgXNP0bisZLzHjoUmnHnnKMX+96c8td1z1x18KJ1FIiWIRN/ynWrCp66tbFhLqR8EhfxsnWDIIopgklS64Eu3uuHWRamByI4KUiH9vyfT0yeM6Au4q/rjgFLFdmTU10AJhB9xSlJY5f1GCk17pizKw7mqY2w8kgdFvgbidjsTlKihZbYJqMTmfUDHBIzXgiSJoxStBZecdiKCCaDG4StHd0RZQATBbQAXAbQIzweE4AqpCkBtUYNE2cC2KMUXT0dHOYTMCZgvEk2Eke2LwJ4vgS+ZBOBRKFoHmMyQOwAVa2hyI7lIctu9MjJoaRZx1oj0UxfZQPboTXfD5DOTlAYl4HJEeByrNR37Ah8LsXBgqkw7BCgGQupWCujwLokdB1ARRSpdL4+2uBjEiINQGUUxohWsJa5+MVLokoyXoJd8jsf50QRUrrcDknu4i3Q/R2zETDtXfIXkKyQJP8r6PmrWefnbuZxKupqTpiFCQUl32tA/6sBhd3QcCahcd9vDFyeav0P3j88tVX/5GCTBKBmNlSfHK6RMnPrtw6acPPfD8E0Zh1Qjc8fvr9pxz8hnTb7/iJrLohblFMyZOfNyxolWUupOwqWI6Vk/F8P1/f3p2UQlCdT8itO27OTUzTkbdwrtvSUcsO8oUikEiBdFHZblvxyTty2waulfojR0QQnjbiqd/VIMlyB6+z11ty5+dYptR6FVHwD981hU8GR0GSm0hBFVUNdEWap3254fvO+qJV19+myiBFiG9qqIQwhWqJsxY217nn3DyrJHlFYulYIqggjMfNXK3xrZ99ETPyueQN/P+jxRfwWbB3Bo+yZBOExn6BimKpof6cxVEKCmsIdX+nEE86qvgI6XTVFhdowHmhxZslB2PxEkLezJ/6iEQoUjJdMWE2bQfnHgJ/CPfByUcVI8SQm3CrSC0vM3CS2mIHiWseR/Q3K1Q/CFB9G43PE1IOTnCLbMbugpoCoECgDCkJpY4gkP3MeQXEmwIfYv8Qh2j8iehtYnDTlLYJkHCjKE93Ipk3Ea+WoAcmgXhOOCOg0gYmFCxP4454iDYWcsRc1pQUV6B4qISaJofghEkky3ojrbDtAVCIQKfGkDQHwZ34rAdBkIAZnW5m1VNECgmAddAtZigvi5B8zbDad4HoLasngDQS5fD6R4uadnyhAX1dcKofRfxdWe6Lc0qJMiXTu8ytSc84RmimND8IbBIDbjkb6Qk21N7IiVdp6cOBZe2nupxEb01PPtPwiWxyrF7Kn0lez6ZM+MP6Pjy5gl2T9N+RDHCrsgJty07wIi/467HH7207ocfcfk5F6Eov3hlPNo61Up0jhXcytlj3PiXhMt69LAvzsy8rKIxb1TMOBfEAbZ8/RyKRx7ylN2zFZH6JX+Sw2M9CXiyC6Y7sOzB0PsWBqgqeJUFzpL57T88bZROP7ehp2HpDT2N30BoAeTv+dunqauNSNy5CoqiJiHswJsPPXNa0O/DXY/dI3R//kaeQnoBRdGjClUshzuGBHe4Sghl3EkURb+87vzAmOMRGHfaCdzsrkAvifYUMKR4kYL8mqtyKrOreCRPf0146U66nOhPKwZLpmBK00CyCRVidY6FYH4YhWt7OQHPuShqUoqCuPkuUUzE150JJW8zjGELQQFB9ahwcReowUYQrglihIWwgnB6KqCULpeOQ48KaDFIDkJCoTYCfsBvCPh9QJauwkwKUFDoqgJCAU0Digs0rGtbgtGjh2Nc4SS0tnKYJoEgBLofSPAY6rd3IJfoCOoOwk0EB487DqUjCLYk34Ie5DCdBOqbN6O5pQ4N2xrR3RlBtKsbXe0W2tssqChBwB9DLN6JuGnCTirgFiDshPsc9CiBYwhvAK1StFr2NdgBWW3gGrTCNSB6FCJR5AKoNghl8I9+C+amE+H0VEhylsckdU9GTy/RVWMCdwlLWlYbzI4Jgpu5aYUl5heZUcUOcyMcXcrlyeqV8FSWhKxGSeGdjG5IkWlFXAVRTMdO5OdNv3ok0XzoXPq3xYoebJQOhnAhAJ9hhG+97A+3ldeMwHknnHqKYN3DNU2LKVSxBBfUTiYKCSgTQhKVvCiB2z0VFdN/e2x2URnC2zeio27F+ZWTj8Xmz/9+O3opkYuhhvcUQgz46qGnDDvIrLmOxMUOOta9MQ+wkFtzwC1ty5+fYid7kDVsJrKrZ17tuOKnAoCiG5HWUOvU5rbWqbUjxrzxx4uvJeUlZasfe+mJRt2XU+c4suPPnWWVZlEJrlEjf3Psh8cbeGQz8g762+lwbC0DYOnl2b2R5QS9dA+8iT7ypOBWENwKpicpewKo7omUKkUSJ1XjBvMJQjjM0CQ4Zi785UvlfIT0dRDBVRn6evqPbvktvuFUGFULoOVvANViUPSocGJloP4QqEdM0qPgoUkg2U2gWW2yqQmQzEXFMhRAIfKurSSHRjVwi4CZAtwCdMUAhQZFAfILKZZt/wDDRxdir8q90bqdI5kUYIxA0wi0gEB9ZxiGrmH2Qcci6mzGlpal6OnQUbe1G82NYWyv78SG9R3o6QRi0W44pgIrAXSHCWorRyI3x4am5iPbKIDqKNAF4NcAQE0IqAnZqq1HJYgaaIYI14L4OqXOg68TauFa8O5q0Kw2yU/gGvxjXgfrmADWMgNUi2UIw9gyUnKl1L2pz9wOwChYB9UfQrJ1mqQ5S5Ec6ZABIhxditR4xp6a4aCmUj/BfMRVbBZI6yWItKCK0msvpfN2Lhw7oBi5DYUH/3VBeOWTiLd8+weq59QJwVVFoYwlu6v33WPyk3fffPvy7KxgA7hQqFtxIRCUUsrktG7FVFUXKyOEcztZ4Muv+bB0ytkQDrB56bMoHXPQS/HO1Yg0fPsHQjPISrthx32j/p3OZRjY0ZAUliAgaOuyR/cp3fN0xNvWzOmuWwqq+lCw57nvu+2bGoRUTiaKP/TEq/+dd+QFZ959yd3Xir88frcoKypZtnzl95X//M8DPUag5PvU0IuMCgFR/SG7e9vhPUv/isCUq6AWjJ0rWLzEm6BLPFSaSCCxVyNThlBqmojkPWhXi8AVwZTUWSsnzTOwAxBWDryOM+5GCwQgZssMWOFa+Id/hoxQT3hAmWJEkKKbUiZ4sgCJjafAGPMGVCMCShmhigmRzBdqwTpCCJclMkHhdFeDFqwHpYzAkyXTYjpRoXFApwSKEDBUIFf3wbI5HMbAbQdCONB1Gzk5AmWlGtZ3fomiEj8OGXMYIs0KIt0cti11FvVsjtrqkfOaoxuwauNaZBEdPo0gJ6hC1QDBspCjlSDLl4SicCSTHJ3dDCUF41Cc34XiXIrC7AC4GQV1LGRTQKUaAM/BqUkJiOZthohWyahLiwlQG2rxSvDu4SCUCapHQQmHMeIjEABW3eEgvi6pwOxWXagUvfFy+VTFwVe+FJQyxBtmpghgXpMZVRMSD7KCGSPzjJRStDQoTXBvqlSa1i7cNIVkKDeLTAm1jDzeHQxbEhxz6mxf2d4IffXne4n7LL39zJgdmHPSqcdkZ/k7HC5FW4TgKuOO4XCu6llFq7/+fuVvNzfUz6Kar0tK6MsooXz6Ob8MFBQi0rge3c0bTq2dfgyav3nw3kwc4ScPevR4CLtNeXR5B911X91hddejcNyxN7b98OosJxmFv3JvBGuOuNgxo8MIoTYgqKoqlpmMVm3ZtgWV5eV49KXHccvDd2H2iUef++//voCrrv2D8ffH/yEUPdgoeIYAheAa0QKh2Ld3f6QYuQhMu2oMWCLoybT35k5kpjjpMF5kzlfIEM/wZgOCJYrA7QAUX6fsr5c8AyJSeoj5qdHhroqPIIQj2TwFyba9kDVqriQSKSZcnoVsdgq0SMScq4IoJlikBqx9Mozad6FQWyj+DjlNiHCo+Rvlg/F3AN3DJdsv0CL/lX0MOf4c+BRAJYDfR+AQE6VF2RCMgNkEyRgHsSm4pSKZADSNoHyYinXRLxAh9Th6+rHQYoXo7uHggkBVKZraGw/e1rIFwRyK9lACHe1xtLYn0NaigjAdEB2Ix5JIxGx0dplIdBeitioIn14HlmCIRiKI91iwk4BPAQwtG4BbJQFxQLLaZNrTXS3vRVAoBetlK7SZB+rrBCUcesViqMUrYW48WUZErtYBobYUw4U31ZmBKBYo4SS79l0C5ke8fpY3Uk4It8RJtZjEEWSqhwxVZnnQcE3+nPkJ8foX3DSkVyQg/09SUUIGhtBr/3FVCMoLD77rtp5tnyC69eMnFCOnLk03psy2rCAhgEIpcxw7oFBBjayi1ZqW3fTVt4vv+P3tN9z0zNy3nqZKoIVz5ieQUUKgaOyrZXucCWIL1C17ySgZd8xT8fZvkejcfDxJKZEPgPENQbtk0AhhyNCE+6dp2WM3FIw6FNyOlYW3LoSgCgomzdms6IEWVzpcdi1SNdHR1Tn26X88WPDdm4vIPVfcjjnHnI55b777yt+vuwnXXHcTYj0muGPmUuqdtFylWvZ2u/27S5Jrn0Ng39tWUl9+nXDch55Z+XDxA4/dl86Z0u2wJKWenDlT0B3Rzq0gYbEyUDUBVY+6iscp2XRJpSUcVE26KLUKqtmw2sch0XgQAqPfghJoAVWToGpCsg4BqNlNXiQDqiZgbz0agqvQR82FoiYI9YcAMw+KP0RoVhtcABGieziQUyfLjlKBKCe7HAoHfCpBXoDCZzhQDIY8fx7iPQJ2EkjGGXRFhaYq4IKBOALDKv2I63VoSq7DMQcdjqrgCIS7BHiSwrHtgOFXIBSOeFLAsfNRnD0CxcFsEN4NwRkcpqKtTaCtKQujKqagrX0lIt0WumMxmDEBnegIZhnIzwZ8WcO9qUW2dAzBRiBRBEFtQtQEob4uKIFmIhKFMpWgjKg5ddCqP4G1+XjZg+LOjCRqElQ2AQkQR1ZpFBOKHkVg3CvC6akUyYZDZFs114RwDKLqUVDFlB2ontSdK3/nEb4EVyUu5HW7ymEypJe2pucIvManNKuxF6mMeI5KsbjVU5ZVuf+d2aOOQ+vCP58LLpSUwyfuzHvu6PFkotAIFK+MJpj/ubde/O6gC08NH3TmrJu+W7Mc8778DJ1drVM1zQhzISioYnKWKCqfdt4VWbnZiNR/h3hX036FI/ZBy7In30ljKiQzpecDpgyit32kuh4zI4TBWIn9CSl4dVgz2rRf17YvUbLnGc+Hfnzv8kRXO9SC0cgdNftsbnZXS24A4YqqJrrjsbLL/3rLvLmfzHt2U926My+f87u8EaVV0A01ce3F15F7/nib/89X30SIh+h7Bq76oj3f3v2AWjABvnFn/n+UvXecXFd9/v8+59wyfWardld11SXLcpGNe8G4YBtjQoupgVBCAnEgdEgoCYQkBEIJJYDjEGqMqQZMMca4G3fZlmTL6tJq+06//ZzfH3dmdyUb8vv69eJle/HujmbuPfdTnuf9nG/CdoVuvJs4doaQDo/SjUL3wzadHbOcz2fs+BZEF+fdURKa1FUnovpKdOIalZ3uOu1EN8g0aQ8aoy2jMnOdtsJGKIimN9Le93xyG25IJcgqEF30mVABduVp0cmQQNgton2XIyt7jLXkQaMsD+HUMVHeqJ6n5o1AtAfTkjC9aSBxessjO8oW5KXBNppKTuC3a4yUi6jIxfc1OgTfD3CkRdLOUJ+WBA2DowT7J5/ilw9/n9M2j7K5f5R2LUZKy2vWIgpOD+tWbGDpshxJMkGzPkkYJDRbUK/FTB122DByMkuH97C0rwfX6qGcydFfsHBlQk9WYidgO8vvgTQ0FTKzIBKB34NwGgYZa1E6gPH606e800Blp4296lfEBy7G+L1gt1I1qwqRTr2r/EvbDxmjCmPkN32LYOws/EMXpC2ItoXQlrBykxggqq/sSptFx1puZGf+oIOy6R4UxwqTFByT8m0dA2A185XnMSCVrqrRdInYOrb6z/67t7SPPkj1yR/+xMqU93XbhkRrSzqFse/+4uZv/c3H35ec/tIrHv6z17z6lLseuIc/ffGruOv7v/3IP7ztXd/+7k3fv1nahbE0PFjGOmoNFYZPvK5/45WYQDP26Pc3D5/4gpvnnv4psVddI6Tlz6eXHodZM8eEOi9WGaevtyNO0sdsGRbLl8WzEFv5A9i08Ue+dXe+ZzmZ8pKHpnf9ithAecOf4BZH7kl5ADLWibaElR+//sbv3vn9b3+TF/3Fn1617sqzvzP63FOqv3nwLv70HX/1+t8/fMc/JZHX77emt9AdJmptCbswFh69+4P+np+RO+Mj3xbS9eZJOmYBoS6OT7DpToXFsR+yYT7ww+5MrtWChiCdPRjiLHFjGXFzKcqtIZ260XG2S/IVSbsf7fcYKzudqjc1yGyVqDZK+6mXiuzaH6frRMtDOo350Bm7MJbG2dstjEiIDlws1PB9qOJhI1NFYpoKVDiSfmiWD14f5CYFKgBt9/evuam/IMkpTd6GnAJlDLXmJOuHlxN6KUYtbAuqcx5RGBMEEfWWj+cH5HMS2435yb2/ZelQlrXDg2ijgpU9qyhYOZrhAerNI3ieT+hLokDR9gyz01nOOeVMNm0+Qj5Xp6eiKDiQFRKRhIjYEHsRNlns3Ipb0/g5p2FMZjY92FSYMhaLh+Ypyp3BKs6qXwpdG0XPrU8BKx31psxOp1wFGRtheWm1VdlDbsMNeHuvJJraKqRbA20LqQKsyh6SKE/cHOnYzR1hovy8BDwVKVUWJXDPp0aZ4w+A+euoI2k2qS6hO6yeN8uRpkR3h4tCyNhE7cHs4ElfrZz4Sibu+aeLdByUxbxmIf0Z551+9t997jtfZXJ2kg986EO85epX8/n3fvz0s08646N7jh664vu3/mIQorwUnQOH9H5Ysu111zs5i5mnfovRKsz1DTP1+Hd/12FxOsdsAP+PUKVjDoZnky7/vxgkhJCxMdqa2vF9lp32p436kUf+sjG5G6vQT//ml73NJEG5e4ErJbTXqq7JZgrTN3zje7d8+iP/Hrzmypcz0jfAnoMHqPpNXv2+t7+/1vJ7HTczmxpFZCwEGCl08/5/+Yg9fDaZ0ee/3kSNQURqJT1m48GiXEGTlnHd8k4sZGwvQq53d9jz2YEdwUp3K5G4aL+HqL4ihXjkJuf9+BhIAlfooIxVPIK0U3S4sjyS2Y20H38d7uqf4fQ/nrYOlg9xFmm3jCodWLACtwfR01tQK28RKjOLdGvp0M2tpW2CU5/fsYvsNITFYmXDDcv7hylamqItKVqS3pxEGB/HbnDa6nVEkSGOIQoEcRSSs2xk6EJkoyOBiSUWgt/9fifPWd/Dkt6+nfVgln2Hj9CY8wnbAr9tiBLB0amYoN7HZWddzfDKIzS9o3hejNeuYekYGUd4rQiHEg5ZXHslsrDuB4Yoj8iPz2dUCstDZGYNTkOIOIt0ayjLQw3djwGS6S2QmRVCaCNVYFRmDtmhMEu3ilQBzpIHya36Jd6O1xDXRhGZOaO1hcpOo8r7dFRfifb60pYgLGKMMnbpgJGWR9IaSgeLXVHSAmZt4d8XSNjzMJ1j4v06QF5z3AzBHD9PkLFOYmfw7A+8NGnspf70TTcop3TA6MSVQsZR0BpaP7rhe3/72r/ix//5zX/5+Hs+Kv7kkku/fdYLLrn/rJdcbK59919Wenr60k3NfOWRCpVKK8/7QHnFGYSNNhO7fn31slNedqD25PeWdu/JY5zHC6KjP05PX/T/Wf8Xrlk8C/u9m8BUO3Tf+xNvhp5VZ3/kyV9+9FNxEDKw4XwKS7b8dxI2ls2j0QBbGfkXr3zNCdB5YhLlSZojjXaUn5htrDwyefQcW6ZR6l2qkXSKh8Oj934wOnQr5RfceJ1A6m5UljELq8XOa0rZeF2A6mIpKp1Qj/kd9iKV2zGxYl34ycLOO1Uozm4wwvKxCkeIm0vRuoi0NUbbJM2l2IUj8zoFmZk1SVDB33sluU3fJj56RirTtVsYQGVn0lYlyoNbRc+tR1b2IJfehZnamg5qtQXFQ2kmotDCeP1Q3qdNWHRyg48MDZzM7OwREsvCJBFkwWjFTH2C/rLD5iVreGDfHrLZNKot1CFC2FhSkSlYyCTBSgxBNWJseoasI6PZVpViUZD4klgIImL8KGFFzxbOOGEF2fztlLMZ3PwotfoEOjI4GYM0EUq7FN0cRVmj2LMV7CUPoZsjaV/v96btD4AKhGgsT68B00LkxyE7TbLnqnRGAkY4DaRI0hVhZ90qtI01fB8iP077sTeQBBUhLM+YxMXpfRIDBDOb0wGm0Oj2IHbPUzgD24lbQyRBJf05XYNad50t47QCUOF8pSiETg8JGUGa95nqCcB0goBN156OSBYnRM8/mDsR8Jne9T8srb2ayXs+eVF5/QvzSBV0lY9J2Fj2nj9742XZTG4y8GY3XHrehe/8i1e/5pX//t9f4dLn/wn//DcfeLGOw6IQIlk0r1DKyk32bv7T6tyeuyozT/2MpSe96GZL1N7SHrv/XbmR0//N6MRZCMv5f18UPKMyOI6CJBen03DcdPXoQ9/4WGX5yURebbS69y6EJejb+Cf3CyGjBUrNYi9E4mC8vtif3tKqT22NwsQtZDKza1cuv/WC0895XyGTmdM6cUT3hpWW13rk8++3h5+Ds/x5b9NRa3B+/bd4q/CMCO6uo7EzU+jum3VXUty9IBaHkqbBsanarZNU3NlEGIQ2OiwStwdRhSNGZWcROp2AYxBxcynKaRgrP56+O9lpTFAm2HUN9pIHsZc8mE7SM7MpQzAzi0rnAobMLGZqa6r3792VmpksP02U6ngYurQlk0qYh5Zf0spoKFhQcgVlF8o56Csrjk4fouAEbFuxlnZd47cNSQRhEBJEAbW2h6dDPBOh87BrrEG11ljuKhujDRjD9HTM3ITNiSMXcsG2jTSiO5mamaY6N4MXzFDOujiJpDrbYHYuouhkyTgeeUvjDl22y4AURgUYbacbJrsFmdlUr2GkEW7NiNIBRO8uGD99fjglVWBkdhpUiFCBkU4dCcJZfhuqeJjgyZdjVIhw6kYIjdP/OAhNNLvBSJEgjBImzpJd8iB275ME01uIG8sXBEkLKdxmPoC3m0fZDYZdFEFn5jmMqYXeHHcPPJtYaSFORRudWD3brn1388jD1Pfd9inldDcOQpskzi7p7d1VyLo1JYSOfK//3W99R+Hg3Y8s/eXXvjG8dtnQ/Tr2+tOnfvfQkZEOG8sq6654ba5vhHDmAK3JHa/pGT2TuR1f/+R8C/PHNgx/zMGcHgjiD54kf4jGIoUKk8jrqx+4jeGTXvjgzNO/e1vYmCPTv57K6ue+I4maS9MIsnS7YGcLY1amvO/xp5566X0PPfiOWr05ki8N3S9UZjbR2o785kjoza1LTCe7ECOFnZsMJh98u3/wN+ROfsd3hbT0vIjkuB3wMTj1TnVhFqUBi/k3o3sodPMUugrHxY62joagQ9w1XQt1dyCVNJcKZbewCuPpxkFFRlgeOqhIlZnDKR0QonNRmbBIuPdKYy+7HWfZHVhOI9U6RHlkbnLe8WiExkxtNRQPG1E4gnGrwhgphN1Kn66Wl75eyzcgB1Zd8pbhSoayk1ByLFwbejJQcmGwJJmeO0zG9Tl/y8mEnk2zaTBaIjTYQqAQKCUQNggbwqA15Nc0OoFqUzNcWcdFp12Cmz3E43tuxFUBlZyN34rw5gRx00dHPu2mxmGQUq5MMdtDKb8C+i58pwFppArTSkeF6YGgwvTJ69aEcKtC9O00pro2vUEsDymjVJnZ2S7I7LRQmTmc1T8zQkYEO18JnQ2DdBrC7tuB9nuJaqMIGQsT5YVVPGQKG78rsDyCsbPorh9JnPSG7/T74jjjbjezs6slWQjosY4PK6YLUWGRTH6+reiAe7pckKg9mBs+/TOlNc9j5sEvvV4IFc5vKKTQcZK4epEqMfQay6TRVhT6PWGY0silFFrKro8HdOL3ZnpGb+5Zdzkmgtknb86XVp5/q3fkTnTYWCak5QuxqEVYvBA4LtHpGf9N6nY0fzyj8RmY9vSNqx6482NSxhQGN317evetJBrKqy/BLQ7fZ7pIKKMtZWen9x0eO+usa67wTrzwtC+fefkFHzzhxZf+8p+v/3wkVFomipQHr8UiO6awsrXWY9d9UlbW4qy49M0mbPV2b+B0CLoYetLdDXdVgYuGjAvMxHnwRapADIvoTsKy7A6yOurIzqFgEBorM5dSm7XdkckmQvu9IJJ0m+DW0o1CZtbosJjae/Pj6XbBrRmchkiOnoGqPI3Vuwtl+cjMHHSoxNLy0k2MUVBfKajsAaeRIsxBmHQyn/6ZjTQ6sezKxu+uHD2fkhNTybqULYeSrejJSEpZTX9ZUmscplE/wrmbTqRglal7GmMg8gU6AtuklYXtSJAQeBGtOYuzNp7B2SevYa51F9XGHlzbImiFNOseUSuhNV2jMVUjaocUnQqjQwWKeYusjnBKJ0Nu9S+EjtO0Y2TcLb3T996tpYKlnt3QHBH4PakJqqtkBKRIhMrMYeUmcdb9AGH5xIcuRGRmEUIL5dawiodN4vWjUyIyxFmyy+4gu/IWwvHTCae3COlWUyxb+jrMfOsrksUkrfmBrxA6lah3oLnz19BCqpcRx6aZCxZVDd3r0SziMKb/zuAZ77i+dei3eJPb3ySd3OTiIbgQIGT6+6WUsdaJi+n8TglhFGf9MMqL7hoeGUOcrWx8ydeVI6kduBsh3aqVLVLfc/PXu5X4/D0tFrU0f6iNWHQwyGeFJzwrMk0cc1hM7PjhWyorzyBoTJ7cmHgcmc3Qt+6KrxsdZ828ekvGXhjl3//vH7/5/G3P4Qv/8tnJV//ZG4kUvP+9b+fDn/2nquXmJrVekP4arS2hMnNx4+D57b0/JX/iX+ySluN1JahdxJUxYLp6AyOSRYF3yfy8Qyxm2c/HiC9K/dW2SMIiOsobYflIpy5ENzZNRqkgKSwiM7PGLh7qRqoZ0UldMtrGKh5C5SY1KjDCbmkd5bUJi0ZlpzUiMRhpdFgyye4XG9yakX07jHCrpktDkvlxg91CZGbTp1JYNKJ0IPUBWB5ChcJ0DD/pUNRGyLh//RtvqSiFIw1FpXCFoT8rWNbjsKRHMtKvaHpTHJrYyYUnreWU0fU0PUMYpa1uEGkaDRjKCCwFjnQ4d+MGpicPc8fDv0CLBpWigxIQeA5xywU/RiQx7RaEfp5lAwO4qo40CVkdoEZeduNCxdWNcbO8NNxIBekKsrwvreC8flChEWm6k8HyjbA8I+2WljIycuQebYKKTiZO1WSnNSrUKj9ulN1Ct4aMtFuozCx26QD5jd9FlQ7g7b0S7fcYlZkz3RtdWV5K9u7c9KLz+Quh088TjO4cBLqrcuwcFN08zw496RgK1/HCpGN2+x0PjVChjtr9+VXP+2u7Zw1TD3/lK1JlZ7qQlW7iU8o4kVESpxF+diY77eYHH7Hc3id/+Jtff+nHv/nVV6RdPJTo1Pylw9ZQYfmZH88NbSWoNage/P2Le9dfTHPPTy76gy7IZ2kPjsly6Lwnz0Av6T+UBdepk6RM24Xa/js54Yq/v2V6z52vCVs1istOpbzstE/rqD0ohQpSKWZ5389/87NvXXX+c+971dWvOhPC4l/hNMYnD1706a99/jef+5//4q2vfN05QwMD2+ej2EziCjs33X7se78Wdp7s6he9SEde2QgVLD6Nu29klzFgnnGApYeGmI/aWoBbzK8buweJifKdPISUY2hknIpaOsYkHWeRKsQuHVhIa1aB6UBTpXJr0nIadG3MMjOHLB3AKu9Ly9bOk0xYHqy/EfxemFsH7cFU1p2dMYhECLuF8XuFcGvG5MeliLMGkZiUIZF0xTrGGJlZdsVrli855aie2Y2SLkIKAh0jpU2oY8I4YuWQTa0VsO/IQ/SV1nDR5q3cv2cfR2cbuAgi31CracqZxH3BhSt4cOfThHgMLVG0mgkiCZE5iWOBSQKkLYhigy3zLOlZStaOcO1+SiLBLZ4M/Ze+Oc1AT5WpaZvQ4T3Mtw0yguZIOhTUFjh1g1FS5Y8iep5Kn4CVPemqsroGq7IHLWNE4Qi6vpJo/HREflwYI5H9j2tht0xw6EKi9qCQblUYmZ/nS3TVtAhtRGdA2GEXIpw6Og3pFbITOzf/2O5sFOaHc90MyM7e/liosHpG+2oWU8jirJL5yZ6T3jA7cecneofP+/tTpZ0fN/OenW4WqR24+YHtxNU1u57ee+UtD9z7rz+65We9v/npT7n48hfwiquv0YL0ejU6zlrZvh3ltVfQPvgIs0/9itWX/t0PZnf89MVxe3qLlet//P8aIj5DXtA51Kz/Jx+D0RZShdWD93xIR23yg+t+cOCuL1yMgZ7VF2Hn+h+PvZnNQqZPBVDho7t2vrSQcQKAoN1YFkdBpS/v1P/1A/+q5lpesnPv01cPDy27gzAsGtJeXUf1ZY0nvy2z616Cyvbu0X5tuZALMmWzWBRyzOqn83RaCPJUYvFQsdPniS5Su6M/MMhIIGPi9iBCW6lrrnSApLE8XVXJCIxCJ65Wbk1YlieFtrF6nkIVxkiifM0LizOt9mC9te+yelAjjFuEcZUo9JEiopDPUyr0kLV7KebW315wK3ty2eH7HHfofqlKB9I/QnNpOngNykIUxkxHeyC6gamm80QziYOVnyxveuOhgfvfuVxkKuQzipmGTxQZssairASxFWFy6VF+ZPZpXLvI6SuX8YSe4fE9kygJfqRZuqR315FqdfNs4DHUIzGxQWmFrQVuYsg6mpwjSUJNKdfHmqEhHCbAFMnaLgXayBVv/LGRmRo6dtLWbt5Sbwm6IBQwtAeFsHwhenYL4VYhqGCqa+KwOeKHtVEvqI22g8lT2u0DZ0RxTGw0RuRRKjetjNNQOI2i61aLpeW3FXPlfcocORe3cAQ7f5SoulYniWuEW5VChejEmZ/RCBUa6dQh/bpJmktT8ZPT6LIm0hmHCjo8BDkfPS9kLMxxPASzKPZNpG3IfKvamYOlP1cFSRwUKxtfetnEnf94f3X3T78zcNKfb4rjmc1CpixFoTKz//Ht6w80G/X8L+/8HXc8fC80q5ArctHFVzDQP8CTe3a+csOq0V9Eod8jkBFJUC6vuexfZu/9t/f6Y9tJAq8/U+qnfeCWL5Q2XXNBSoFe7AI+zplozLNuFjtbAOS81LFzCv7BUwWYe/oX1/avOpXYn97SnnwCO5enZ82lXzYdPoCZV30lzsaVo7e+8to3X5QrFA9ec/nVLyiXK3u6eQnLly5jxdDwfeigLLpCEru8r33wli/GtcPk11/zZpPElhEyEiyATzr9gE7XiynISSz0fIsUZ90NSUdZZhJHYqSZx3t1bNXE2fmnuInyRLVRpFvFLh5ChUXdmVQrKz+unMws2K1aU4W7Dzx99eMHHx08MLWTmvc0yLl0RCDABhzAscC1oZAFywIdgNKc318U5/cVBl7fn99IpXgybvGMe3KV0z5lZUZ/YbA9Y/wypiN57fbii4xcRmupVr7i3CWHv3FAVMeoRjl6cUmiNnESkiQKnQEpwZBgWZKpaoMHd+xkWd8Q56zv51c7pqn02kzN1Fc+tX+avAM6Tt2UrjQoDEYbdGJIIsmSnlUMlW2y1izlbIGcY1MkwC1vwwxe+ap0cqlCDDJ9rd3qIGUjIK1Qkp3BNJbF7YMXBc2Hrq3P3r5tcvphJusH8UyDWIRU25pGO/3uwEAYQxTTH8X0aynQxsUkvefbcS99PWtYt2w9a5ZseGp0YOUthWJmDtMaImwPJiZxMDKSVm4SkZmjuyky2prnVna0KWaewZnOG+a5imIBjmKMUUIYPX9IC6GNWGy7Xzzk7lQSQmgT+71Ofuih4uormH7kv9f3nfiavJAyMgidaG25mcxcT6n01Nv/8q2nsKTEcy+4gBddfGXj0jPOfsfGdZu/EfqtoUazNqqTKN+1fyeR158dOuk/cyNb39vY9wCNQ/efX1y+jfbhX53Ppmv+L2fiHyCpC6xn6J7/GJxRpmKkxuG7WHXGaw/VDz30V2F7lvzISRSHTv6SjjsGIEBJGcVBbfQFz33uO84688xH3/K3b1r+iev+49ELT3oOm9au44Edj7Fp/SbWrt78zbA9u1HKzqpSqrj15P++3l1yGk7fCV83UXtw3sl4/OrTLLQHx1igxbG4ddFZP4p5im4nTzHtgWJMdz8to/kcBB1ndTC7UdiWp4qDDyPy49VaWHzo6SdffveOW3r3TT1Io30YHULGgWwWinmJJW1aDUnTB0XCwBJNT0mQzShkYmNlFMooYu0TmCb7xm7HNbdTyVhnlXKjN/b3nUd24EU3WJXz34cq7zMg0VGWY3bLQguTOMYqjbmb3v/tvof+5pURDlHkk8/laQUJWStBChsdSRIRExlNzpL0lzVPHxlnpC/LBSc4CG2Ignpetw1Kgp0xSA1CGrSBdhtKTg/LBiosKRmkniPn5inkspRsm7wFZvSv34u0PUxidXrjRTeG3UIIBGjdeujaYPbnn61Xf02UPMlMc4KZBsz50IwzWK6NcQRWIUt/b0LDj3AFzM4FTE9owgTsjMSIkCgco1kfY+fBx/n9PlCuXJ+3RtdvGDqVM9ae2zhx5fobe3vTtaRuz2wywdRWkeZc+KkLsaNKFJBuRLo6hcRJ4bAqMB1D1HysvVgQKs3b643QRhjF/LCyO7zswFjTvyfGaNl74ms+t+d/r7rWm9j+ptzg1q8mcXtQypSq9dxtp3zmimte8vVPvv8jr9+8Zs1N6eA5KEdebdRSMu4rl/clSZydb0V04iqnZ3dx9GKa+x+gfvBuKhe849bmnt9epKPWkLTz40anCwBxHCvWLJIsL7YlGAzWHwMpmGOIzNqSUoWtmadeov1ZCsMn/M/+2z/9QWE0heHTsbJ9OxJ/diMdOrAQ6VrFtizvB5+//sy/++In7/3fm37A17/9P4hClte//JV88A1/vTQOmyMpNspIqdxq3Nh/cXDkNirn/NOdSEV6I3c98Avij8VroPmYNrMoW3L+ydTRapvF84PuB9fdT3f6ShIXbVSig7KSQqvc4MNoGW/fffCiXz/68OijR3/FbHMPOQdKBRgYkEhjYTkGx5VEYUImb8jnFH7LIklsqp6mejBAJW2G+2L6KjZ9lQKOLGNEjF3qY2aqjZe0EZkpkpnvk5v64cuLuY0vzw6/etIafNklWAPb04MhXigDpQqF0dIMXvma7NJfvnLJkZ+jtUsQeCwpF2n4ATMND0cKskLRiA0kGik0PRXB/hmPpRXJtuVZavVJYk+TdCqKBEMcSQZzPQyUSmRUG781TphxGK70Usxmydp5eu0AsfRV6MpzPi10Ys2beDraDYQVChM7eu7mr/sTX395o/UAtXAGnJiJmmasmqdQLNIzosgmMX4ccHTKRzmaJPA5PB3QaEOr6YIokC8pSj2QLYQEQUi7boOKiHVImGharT08cGgPdz/9vWI2Wf7609ZdyqWnX3bLicN9O8gmLkGcjY1IFEYJabeQ2RmD5aVpWdpm0Y0/D+QV2hKowMxvEdIWE1Iwi1k8IFyUZii6+DWENlKFSez35pef9Q9Ocfja6q4ffCo/fNqnCRvLpFRhFEb5keHlt520ZQurlq28BWn5XmP8dMtyq+nmIc2e7MJWusNzo8NiftUln7Nyn7rWm3ycRMvIshzCo/d+MLPieX+9eD6wMI9fyGM9xr90vFLxmBmCMdJ00NgLJ0j69/r+332y0LsMIVXQGNuOdGwqqy64R4hjgRFaG+lYdksoy+uvZKe//PefFh9541tecnR6ZvPwkuH7hgZX3qLD2qjWKQnJ6MTBzo97T3/v10a5ZJZf/FbiINu1OBtzLLa82y4cL0jqfAiJEFiL37z0oOpQjLo/R8i401O6Bm1pY6RlWZ7l9j4ZtbX1u8d3v/im+39efHDXb4nCkJ5ekLGklQjiVtqa5oohhaLECE0UwFysKeVjMoWEnkoWWxZpNwQThyN2PDlL72Cddas0/YUKkR+StyyGVwyjgzZHZsZwjKKvnMEEh4n2/ctgbvKGR53+l1TlkmsuMPbA4+nrT6zuTttgYO17zs9WH7i9T8wRxS71VhuE3ckt9fEDH1cIcpYkcQ1+pCnnBTsPa65cB0W3iZaaxEA7gBVL8qzocxEGAm+MbD4m52bJOwUsKbGtPD2Wweo9GbPircNC6/kDNo3xs3wBJHM//U40/qVrmvX7aSubWmLRThStKZjzLNxigUKPwigfIoPX9om0pFFrsWdfRK1RZPnoAGtPcbEyEj8MaHtNwljT8iWZgkMQtWnXNWGgiH1AC5SE2dohfnLPdfxm539fvGn5hRdfvuXK4IJNJ15n52VM0B5MjAokIkl77cU3tLYxOkZoO5Wcyzhd/xqFID4ePj7vbVi0zjxW3Zu2EkbHGWWXDlc2vYy5J3/E0HkfHEpZIUZqRGLbpYMb1mzY/op3/sWhv3vL33zg5HWrf9bNHxGLhHTpfLwjfIq8/szAiddl+9dd2xrfgTf15GXO4Ca8g795W3ogpDqQ1Oxk5juADl3+mNSn7oGhPvzhD4s/gm0/DuAqk7F7PvuZ0shGhLJzYw9+c5ldGGb5ue99h7Kzs6bDR8AYZWczcy3P7zs0MbW1t9z7VBxW15Zy+YnhkRW/LWQyc6FfX9XZ3ppOmyKE5dbnHvzUv9vl9RQ3XnOtidoDnVJZHCsOAbHw2roTYJUKrbowlLRNkCn7YAHOKRAImaT/nAI5NUZJERVULj8emdLBn9y7/c0f/dYXTrjhjv9yp1t7KOU0+ZyNkhZKCTJ5G0SGoJWhXpdUq4a5mYQoFDQbgshohJRIaUA7ODYMDSlGhgdotfLs3t+k1a6TcS3CKCTjFMnnM7iZDM16RK1axc3aSLuESULi2d9lVO23fymF+RPym7+JsANhEhshE4y2jF05RHbp8szcr0/BLpMYQRynN7gSNjpRtIMEL4wIY4gj0AnUW1DC4uLzT+Sbtz2KTGDDUIFy3pCYBtq0KeSgt5Chks3iKEUxV2SkWCKfLSI2/MuLcIcexmhlMEoIGQupIt18+K3+3nf8vjX2+S3VYIKmlaUeJ+w7Mk3DV1i5AnZekyv14CU+c/WAZhAy3QwYm43Y/bQk567mlFOXM7I8VQlroWn7IX7LMDPbINEOyk6Ym2szPWUYPwjVKUXoK3RikELhOhZSJIzP7eW2x35p3fHY46cL+s8YHVl/o51x68TtQYMVdA4wATJBOs20bVRhOmdSEcgEIYwRMu7MDkznuk3vs26sgECY+fNCdObXXf2AMEJabZXtnZt84HPPL616bpKpjP5Cx0FFShUKEnfl8Mhtu/fve3NGOeKE9RtuFAjTsfKL+cNnHhAsjDFxTmV6d3kTj/y9P/YIdr5EcdXZ4839vykUNrzmH9PrfEEy0KkOzDyQ7Fny6qz/B6pynMR+T3vmCUZOufzO2sHfn6vjgNzgCbjFpXfpOCinlYG2LCcz9/D27W+64k2v/ti4P8OLn/cC/utD/3J2PuNWtdcelEJoKbucxc4pqJxG1Dh0oT/9GP1nf+zHC4vOzms5Jta6s1IUx6qsjleRiU7rkEqpOzDKLmhTWp7W2hIEZZXv2Z0ERv7snns/+K07b3B3Hb2XnIDBfoVyBJajUUpjEkkmo+npjcnlXBQFBC6NacG+J9vsPTCDUwxIlKQVxDRamnJGkssolgyU6a1YbO0ts+/pXh7dvodWo8qq5TbM7ccPetIyfKiXqJlh75FpeoseI73LyFolCGbIHvjkVqt2R10ue9crTG7jDcJoaYzQ6Nhi8PlvFu09V5We+nJ/mMljDGjjU6u3MSZhuDeDaznsOtokCCKEhpyTvst+HGErwZkbXcanPfwkZvkQ9BcsKhmHjLCRSIq5EkuKeXJ2iFz3sU+QX3tTOjcwUkgrFDrK+of+vdk48lkCnRBk+whMk2azyv7DTXB7GBzOYkhoe4J2OEUriplpJgSRx1g1YWKij41rtrD2hAAjDdVqgh9LfN1CJxmiJKBW01h2Qr3Z5OhBgYgHKBYExZ6YfCUiTFokCejY4LUh49iA5uD0w/zjtx7mh/ed9pHXXvyWpy7asu0zQgWVJPD6ZIcKnW6UtIURWnRR+N25zTPmWIsIWR2dQlf4NF8ZLNrx69jrzw5u/Wqmd/2/15++6b3F5ee/D4xK4+SDcjnn1v7pXR8RYGQcNpZpnZKhpVSBQVs6MUp1cP5m0Zwst/zcx6uPXrfFn9iOOvWaXdI0h+LmwYus4spbTOol0n90g2gW3JHWs0uTu3/IRRNUIWJv5smXCxPilobvqx1+9FyUojhyOtLOTuu4PWg6nH0jLO9jX/jcx848YSuZJT1894ZvcuVZF3zjz1/2mm1+u7FcdrYG3dIHnbjCyk63x+7+iFEO2eGzP6KjoDiv436G/rorR15ofsyz8BroBoV01GpptSFjY+KsTsKi5dotyE3+ZvuOV1//m6+e8sBjd2IZqJQVYQDjRwyWrXHLhlxBYCKIk3RqHwUhlmpS6VEMr8wzvCTH7PgIjzwywd69hxgcFNRmY2ZzTfp6HOyswbIsHCvL0lELy1rPQw/tp+1Psnp5QrM1R3/BQM6lUikSR5oDh2YIw3EGijlMsR/jlOHo7yh6e76jht/8VgZfcZ4AmUbCJ1Ks+qslTnsiKe3/IYmbp+WFlAoZkILJmodGs2oggyUlu44EhBrcPAgjOHW5zfhkgHQTynmBi8A2EktIXEfSXyyypFSmZPs4az54C73nfSANtDFSSMvX3p6r6k9e+5OpqV8RZwZQuX7q7Snmmk3GZyJiehgckAQ6odEMCCJF7CXUPJ+ZhmK6ltCs93P2yWdRWjKGHxiCJGSq3iAOJLHRaFml2W7QahqqtSYy6WHViqX0DMUkzOInIVpHxA0IQ4FJYpJEEnoJOtaYSFLICnYfeoAPf+eN629ac/EX/+x5f3XTyeu2XE84ty4O/V6lMrOdAWO0MChcWC0eMyuYXy0uqrnFsRsH0dlqia4mQeUny2uvpLn3Z+i4NdQZXkohZKyNtqLW1NauTN7JZmfArZKERZSMQQVJUF9pOjoHI2Sk46CSGTzlP6xC+ctB/RCx1x50yoNEk/d+0CquvOWPbQ2fzfVo/V/JLgurSGiPPfC3ufIIAm2H9SNYbon8yKk3pg7F9I2wM9npfQcPXLxx3QY+/q60Hdm0dK2p1qtrtBZaCbBsu5VEUT6lzC7c7M39vzrDHTgZmRvcof36kOik+iy+4bunrpkn2hxLWzbdD8+kh4Eh3UN3YZnGJI6y7ZZ0+x/f/tSeqz73o8+//q6dP8fNQE9JEUcShKHUq/AairDh0J42zE01sFRCoSTwfIPvh7gWaFMjKkaU8gVWbZUsXb2Gh+9dykM776dUSggqGiN8lCVJ4joZp8VgZZjeoZDTn7OG39+d5XHvAKuXxyhVJ5vpx/ITsoUSfYOGiakGQdACY0hyMUq7hDMHqHgfPddpPmZY+YGlQhXGMYllDMhNf18oJO1mcviXhKUK2jSJooRyNn26Hq17uJZhRVFyaCah5WlGBx3a7YSjcwmrRtJLOYoMng/LelyGSjmKGYc8VbJrPvCwWfKyy9LMChDS8sOpX31l/LHXv2mmNUbs9mOhqE0doeY1ODKdINxl9Ax4BDombIVMVROMVSKKG0xNB0xWod0a4IIzzmJgaYQf9BKEdY7OzeK3DI6lmKnO4Ydt/CBifAJW9p7KstWKfF8NTcRsPST0BUliEQaQxDF+YGjUE7yaIutksSyNbWuUljgZzSMHb+GBL95+1aWnXHPVG5//po8PDw3db7zaqNbalkK05lWt87zO7mBaaDM/4F40pOuoZLusDo7rbUFGxmhZWvv8j8xu/9JH/Jmdr8z2b7k+CVtDKfdBaKXslsFIO5Mfv/Xu333yuhv/901PThxAacM1F18VvP31b16RhEFZayOlkDFJULbLq35l92ymceAevNn9m53eTQSTv78wu+ZPn4l5O252cPxf1h8MfzPHTU2B1tEH1xdHTiCoHzmHqEa2Zym5/o3f1SlvMNImzRbYPz52/hd//A0eP/SUuXjbOdXq7Czbzrngu1I6jWqrPVifnNq6Yuny23SSkmyEsltJe/x0f/ox+ra9877u3W9E96RdyGc0f+C1pgdFVzLbKY+E0MKo0EhIdJy1pOVR6N11dOzIuV+86TM/+OH9/0Oim/SUFEIJhNGgNNLRuIWEUq/CtSzcbIHG5AB7n2gzNjtGzxD4bYPj+kQiITAxWIZC1ANui61nFdD+mdz7yAP0ECCVII7bRL4i44LWk/RW+ukZDDjj7E3cdRccmDiAVAZlNfAsh6LlkslncFuCo1M1hJkhLEUMVpaDLjBTa9ET3UgmmDhi1nziFOEMPoKJMwbLk5v/sb8Qt6aTI7eTFLIEQYIXJGRtQdG1OOwHeLFhfQV0KGk1qhytBVTKoCODbwRDpQyDBZesMtiWoscJ6Nv0t9Msfe1p6DhNTpZ2q3Hwm7/f/8gbT6/FIZEq4QqN57UZq7aZqiXEZgmVQkSUeDRmLVqRpOFliMU0Uaw5OAb1uSKnbT0d1XMILYYQSqBVhEhyZLIBXtigWvOYnk5oNS1OWf8cVp+oCJNZYs+l4TWp1wR+UxLqFk0P/HaC37Do6xlkcHVMJuuRGJ8kSQh8gdaGvLCInZCf3Ps/3P7orz/46svexjUXvPSlbsGtaa89aJBR2tp2MPIdtei89kB0xVbda7CzfjRpVXAMuKcDT9FxUM4OnvwlKz/0keah2/85t2TbZ6C5tFttaJ04Tq68779u+ObDb3jz6zdSshnavJH+QoWPfPaT7oHxsYnPfPBjpbBdX2mkCtDaVk5lT2bJadT33UN7Ygf5LVfs8Ma+tzl9kB8rTvpjh8EfPhDSZNn5DYPs6A/C+j76171slzezZxuE5PrX4xQ6ZiYh4y7L4N6HHnh7UTn87K5f85NvfLtCDF/76feuOev0b1yjmyH/cO07P75qxapfJlEaAy6t/Lh39N4PamPIDp/1DyYJ3Xkikjj2TV0cr9Vd6ywwFLve8c76yBiZaG0pJbSVHbq/2WwNffNHN9x63U8+I49OHqanFzK2Rb2eYNkGy5KYRBCGEt/T5LIJuWKT/mJI38qE3sFBpg8O8djunXhZj3xRECYBzZqgMVvDW3KAfKaEY0VsOWeAbPZifvPgL5DK4NUNkVenWMiRzRvs3BxSDpDtP8zpp53CbXfUMGGNRrXOYK/DQD7LUE+eTCHCavZxaOooSVJDigx9hR6SRBNVQ4bFXVjxXz9sNnz2dOEMPYCOM1pma9aJ/zbcy7uO6kO/xS/lSEwKPKm2Q4Z7BV4osHzYstSi1mjhuuDYYEnB0opLrwN5J6S30suA6zF8wnsDteqtAyZtE5SUdqu6/+uP7r7/9VtntEKLApZl8Fo+9VAzVotptEuUKxmawQFU5DIzp9LRrmgw2who+zA1Y7Fl9CzcvmkOHq4zZteJTJM4AjeTZ2p2kkYtoVGPmR4TnL75bJasq9EyLZpzCdVaDd/TBC3FXGMWZRvqdQOtHjauX8bAaJtWe5LabBu/LTAJhKEmjA1JpDGxxEVSrx/lU9/+IDff9YMb/+JP3vfL5572/D9HBOXYaywX8zOEhVlCl2uwELJzLA+BZ8zhOroEHeUtt3S4sOJcWofvsM22a530EEnbYcu2WzNzM5vf+S8f3fjil72Md//V2z+ycXTtj4uF8r6m5/d+4NP/sPexnU+89sSNm74d+e3BrqQ6s2TbdmmxNZjdiXRetZukuTlpHz1D5Ufu+f8NTQbUhz70YSXEsxKcxeJVZNSaOLW68xtvHjjh6hur++84zZ/dTWn0+ZRXXvJBHXuDKeFIGKPDUqWYP/p3b3nXX7/h6lf9+uyzzx5ZtmrVShzF7x65j0jHfOLad72xk3qkhdGOtAtj1V3f+SHap3fLG//CJEFlPsW5s4E4RnjUmbIKkGZRXp0BhEQaY1Sik4xUoDK9T2lted/59Y2/fPeX/vrtP7n/W0LIOoWchRadeUqoaNXADwxJZ8ASx4IkVDTbhlZDE/uaWDUYXpthOLeGXTtnCIkwocBrxZjYJgo1QVyjXKwgVEDfiMQORnh850EcRyKERKoIadkESUBvuQ9lXPxoEuOP8tTT+8nmFEiN42RxHRvHMgR+wPRcgXq9iePEWNLg2i6B30JHGjeZRDYfeTN9z7sBqzApTGyjMnW55OLPZpOx95rGLlqxQxgGCC2oexFaJBydMVy8PsPatX38zy8O4EjBaI8k52gqpYTh/iJDrs+aU96Bu+E9ttGJY9C2lHardvBHP3r8jldfMAvU2hmaoSYWEbNewuG5iMNHJZZcji/HCGOYmIvBcbGzIbGOmZkTHDmsGek5ieVrJT2Dip7CAKCYmgoAG2EHzM56jB0NmZ5J2LrybFZsSrBdRbsRMnZ0hnpNExvJ1MwMYSCYrRl6reWcespa3MEJWq0ZZid96rOCdkvgeZogNARticRFKUAl2FlJqaiYqB7hF7//3trH9+x855LS6vaykXU/kkrGJg4q2gjSJG4VptP6bhshdGfrkHSqBXGs56G7SevGvWcaOmqdX33yhlU9G17+U2lnZjHaMRhlucUj9z76wLvacXDGdz97vb1ssLxfiSQTBK2RYmngsUzG6d99aO9VJ2089XNJ2BoWQhghZGJANJ767qU6rlPZcMV4PLdrlcyvDazy6p/TCYw5rm14Vmq79YforPO7S5NyA4K5p19kOy7Czk1G9cMoJ0O2b+OD6ZO6KyMWGm3k1k2bv6HjxB1dvvTO0RUrbn35C/5EgtPY9fSua35yx6++5WQKY6FXG5Udwo1OgnIw+RC54dMRyg6I2vZipr3oiog4Xkghku4cIaW1a9uQOJbjNJTsfTKJvL6f3/mrr3zpJ5++8pHdd5G1oWBbRH5CohKkEChbo3KQEQq/ZWgFMW7WIBDEjkb4kmY1YdZp07fEJtAHKebrXHjaNn57//00yz5ZWzCXePgtgZsNQe5nYGCAbDZm7YlDHNm/mX1HdiCVhRYGJ9smMg77nSMM5IaQTsKKtTkOHFnNxOxeYiRJ0iAKQob7FMaKsO0Ks9NNpqo+xWwbVwmMspiu1hFJnt7kXqyd79ohtny5IoTdMjqxtMg05OZPuP2xCVo7bqSecYlnPfLCQSUxdkYz3YgwSYt2AzYNCIIwYckALO0v0GvmWLnlb8lu/qDo8vqktFut6Yeuffh3r716NoGWp2j6Ck83wBfUA8P4tME2S/DVNJbyaXk2SZRFh9CMfdoNxfjRhKA6RGm0wp6Je5hp9+FkLNqNCL+lwGnSngiYng2YmUtY23cW/aMhk94hVD1LrV5ndjrGchSN1hyBL5md1SzvW8OJW5cyGTxGMqWZm/ZpVy08L0I6CVFkyOdy9PQpgtAjThJ0DHFs8MMYSymyGbhrx4+484Gb3n3JWa9692uueNu7T1y79asKbenI60+SxDXIKLWkd9KWxHGbrWcBCnUwZ5FJwmx26LRPm9i/0Jt67A3FFRddm8S10fQ613Ypm50+beOJqeFKOnU7WzxkZ8Pi2MT+Sz/6+U++7a9e9frbU6x/Ck0xSVB2istvc0or8KefIGyMn26XlhPNbn9TZvnFbz1+jvBs+oPFBwLGPNtg8dgvBjOPvcEtLMHEQSXxprEyFTI9679vdJxJMU/pEz3R2k58v1cKGcVJa9joVM8ulQo2rFx657Ujr12fhF6f7FCVhHTqSXv8dOMdJrvkrV9Gm4WJ7vwL1tYzU2mMMjoVEwkJtmV5OIUxUMH03MS2m+/90Y++e+vXNj/01N04DvRUFEkIcaIRWuIHafNnKQGWBpMgLQs7smlUIxwLpKU7YSUWfjsiCEMa1YhyT8zggOKcE87itw/fjqkYHAtajTZSCtpJk3YAI302UbiX0888galfTlFtTCEtweS0T9C2Cb0mrd79DPUNY2cmWTO6gbt/f4A41sRegmXAdaCvUKbQ0yKOhjkyuZeM20IZRc6y8WKBnqljW2UK47/Eyf1blbUfFB1epDRCaGfrJ7JDXsubnf1fXNulnbQpKYEEEksSacnGJWA7UOmF5b0ZKrrJxpP+nL7TPinSEJN0uBYH1TWP3Prqz87EDWqRot3O00zaGGUIfMlMy9Bs2fSUM4w3xsiFgno1IuvmsKKYug+tZsLRMcH5206lZ8V++tU6jo5PMtNoEjcraFElavjMNRKmpxPK9krWbe5lzmynPaeZmRujWY/QiYPxGoQx1KqaEoNsWreKg/XfU58JabQiTKQIvBhDQtwyFLJFHEdRqzcwiSaO0wRtk0Aup1B2Ktku5i1iO+ZXj/4Pdz5xwyefs+4Fn7z6gtd9+8wtF7w7my08CUGZJCxGcZRP49fS90fKDgu0uwnobhzm2QMwfwMXRmgfuedNxVWXvqXLRIz91tBJm0/6z89c/5V/+NDMR805Z5573ZHJ8XPuuf/ejd/93v+SKRa45Kzz3qmj5ojqBMManbgqU9nj9q7FH3+CYGZ3Pt+3HH9ip919emr+kIv5uArB/J9xL+kfxJ/dOeRUVhC1Jk/WcQu7uAy7OHxfamha+OmOm52OQ78nSTq02g5bQBuIoqBiK8tbnHknlFsL53a8BiFwejZ/Uydhfl5WvEj5iNH2PIXJaFs5bjVN9kn/mqtNbX346bv+4Re/v+nPfnP/zzgweZBMFgquRGtBo5ZgEjAahJVWQL5vOudP+oFqHZO1JSJUNNoJmRwEgUZpAVrhJ5rEh6AVEyaHWLOkxNaRk3no8IOUeiRGg+sYqlOG2G8yU3ya5SsGyPUc5LznnMvPf/9D6gp8D1qqgTslcDcXyNhNbBFQ7inTl99EtfY4tkqYbgWU2nkUHkHiId0K0+M59KE2xvgMF2J0HGNimJ6aRvf00bP/v7CKW77PkqtfJkxipQeqCovP+UxpWaNZn6n9gNmiwyE/ZNhNP7OBomCoIqgZzVDZJq99Vq+7iCXnf7FiOvZhbbSlpAp33v3+p/cd2UmQc2m1EqqephGECFtQjzQ1z5C3BxibmcWX0BYqxQxIg4o9wkgyU0tYMbKR/MAsdW8S4iIoTdCMqdcbREmddlvgBxA0bdadupYDtQdp1T2qMx4tL8YYgTSaMIRECKJmhs1bN7Bn7gGmp1qEftpISiDwE0IfCvk8tmUxfngOpdIKWGswkaBQkCSJJo4MOgGBRlmCUlaBCbjtkRv53Y4bX7l+5dZXnrnuhZyx+bmf2zR64nU95YHtC/dK4iRha0h3DWiLieXzupmU06mU08oMnYI3cT+YVPaNAJ1oy7aM/Mhf/+0br3rja772j5//pzegEqgnrF67iW987kuf7KuU94Vec6nsUrzQlpB2y+3fhBQ/JpjZTXnFqbvw795oTOIgVSj+QEXAIkiKWHA7LhL/zOccHospixpjFIefNx42j5yLiXGKIyinvK87C0gFSU7jjvvvf9cZJ5/2aTdfGIMonwo9hAa/l9jvicKwKKXTmJ/USstrTzz4SpEfRuWWPGgSv3ceQ9W1K2OkER3wiTFSKst7+tD+y+7YfveHn9y/feP+6V3sndjBxOQh4hgcCf15BxNDEhikkhRsF60NBoGFRLkSx7Lw/KiTUwm+lxC0NSOFDJ5OqPltTGzw2hrLkgR1Q6LAyhkm5+Bp6wnOXns6g/VBxpuT5JRAaoGyBPUQgiZ47Wnqq6bZMDTIur6TeOLwo/SUJGTAb2h272xRG4xZ0lemt+8IGzdu5LZ7d9LMaZxayL7IMJtN6C1JIn8OIYc4MrWXcjmm6AhMEOLFFmEjQZsqSmtKj//9i1Vx66UiN/qLbuqxEU5r6UVfXlKfHZuoPn4bflkSebDENhC10xu5oogbMStGV7Pusm+eqXFbwiQSAUpa/szhWz/7xCP/SZjJMFvziaMSE3MesYZESuphgu9bWBnF0WqNco/AKEUQJ+jEwzQMQQwmdFi5epSnx29DWiHtRg0/jLBUjpnpJlobwlAyO5lw6vrnUPUOMDk3RatmCFvphidbsAmTgCSCes1wwshqdkzdz2zLJ2yAiUDZEMcJcRtEKLCHDLPVOYyfHhV2VmK0wTGKalOjMgLLEchEkMQGocCyNDoRSGnh2Jqn9m/n4Ue3c73zT9eOLF917XDPGkYq61ixdG2wbmTzN8/ecsYnbKUCfUx7u+jpvOjeyg2f9eDUwVu3xd70FmnlJo2Js1KpMAr9nrWrVty6/Re3rb3lvt///cHJsYuW9fbdc95pp3+yVCrvi9qtYSVltKCDSCuRTO+mhy2bU6L6EYRTOiDxNxp/ZrPIDm7HaCmQ+vjK/xi/0jO2DJ3DYOE1G4lQsY5bQ0lQxS0MPtw4fOflQoJdXIZU2ekkqY0iUmeYUG7taz/87jv/+fovvPOkjZsZKPYFK4ZHbhtaMnJfKWs37n3k4be99kUvfoEUXUOISDCJ68/twuk5AamsOIkTN6XzdkETLBKCLvAPs65bLbhuzWhNK6wRhDXcHOQdyNipA9GEgsgHaUmMSJVrlpQYKTEGVJTQl7UJjcGyFQPCIo4T7FhwQqWMVppmK0CFAtd2MMYmiGN0xkc4iplaQnVunEtOO4kf3n4fnteiUUtQGvwQrByU+qGZQKP3djasfAFP7HwST0UII9CBYE4YtPAITQwFn8GBdeSsZUyOH8BvSYJKQtPWSAGVUo1evYK5AzZTtYierCKrBTqMSWKbTD3AsUNsvZ/8ro/fzKlfW9ijm8QyKje99vlfftHYwTN+NNOqEkQwVEiYnWtQb8LwgGAkrzj1qus+ZTLD94t5M5WRJgnKj97+3msbkSGwNBpFPYRWECEsSbVlqNagL1fi6FSDIDH4gSBMYhJtiDxDEEqqtYS1vZto+Eeo+22SyKLZTJDCwlI2rWZAEllUmzG97hKkcbjt7qdx85BEEDXAQeE1NE7OxTRdThreQtntozYdsHpJFqdUxAQW+ZIL0iYKInp7slhOTGIUzbCK1BFJEuBkFHEY4SdVMnmDshR+08MP0vZPm5AgiJESrIxESouwFNKKNJPNvVSrU0Qj0D8w4mazuUkpug5Ho1JR3AJSbUG1KCOdxE528OQvCR1+LaztvTI3eOrnkihlQEop4zCI8payvMvPv/R1XUq5idqDodcelFJGWmtbKhmZDgqAJMo7lbU/VpnCKbE3lVY5VgbdPHCxlR18xIA080Eui9yPz8ZDOOaLZrFNEoREh62JUzERyi0eDpvjIAR2flnKrFso6xO0tvbs28Ndt93CzUN9mCMzLorLyDqX0Qx57Zv+ije98s2Ph+2prVKqQEgVJkFtNG4epbjqqjuPj5sxi63NHTKNkGnJtXRwyUMvu+SVZ7/skldpMPLI5MGLHt3zwN/e+divLn9w9y0cre5FKcj1SBKjCaMYaQlCY4g0JBqElPiBJtYgE9ACQh9UYrE3bNLyPExocC0brUH6EidRrF9eYSifRRcMOdfBitu87rxTaGuFUi5R4NNsJ0y0W8zqFq2gwRPbx6mXtrN26CTufeI+ykOQtSDvCoLIZnwywddV2qXHGenbwH2PHyCbM9QaBmPDYWmIkpAcDXQyyMGxI1g6YnnZULTBCJtqPSDremStIvb+75FZ9qdfMIOXvFWYxDJSxSaJHbu89scnXfKJA0995S9WNn1BO9Y4JiKfFVREzCUveCeZkQvfpZM4I5Xlax1npLT8Azu/ffe+fQ/QtjLMzvhYdoa5to8fQxQJvDC1J2ezOfZOTCAzglYDnCwEnXmN1zLoKMPAmmU89NQtgCImpu2B0pp6o0YjAKkgK4pccMbzefjp+zl59AyKToneSj9ZJ0e5UEKqiDCKCcKAQtGm3pxly4mXsOfwfgJ3mqFlGtsNaTUjEnzcfIRUEUoX0K1xhPCIfYmwNDYWKvSxnACpJCpr4XgxUiVoBKEnsJREy5hqHTJOH+dsfQHnnfQnPzhlzRmf6OsZeqB70yah16dN537oVsFmYTVuTGczkQQVp7Ty19LtwZ/e/qb80JkfxzRHug9lqSwv0UaGrektRscZQ1qlISAxRrmuW03iDlYQkZgkLMn8yD1WfoiweYDYm1svMz3E9b1XWgOn/xuLVJXm/1WHYBaXOkDUmjxFWjZIkcTt6ZTxnx+5J4WXzqsAVaIT95Pv+cg/fMTNfmh4YJArnnf5rTO12c27dj81dP+Dv+fE9RsWyY+1jXAacfvQhYgEp2fjd41OJIhkoTo4llPX7XmEgDj0e4xpDYGRUgq9dKC8b+ngC15xxVkvjKu16S13PHrbv33/9q+fu/3Qr7BzMZWilSrZTELGSDSQ6IRsJu39E2OQOFiFDJGJ8bSHkxUIrYhMQhxrvASKxX6erDa5dfcYbgGsDBQii7ipMQ70VPLkdJ5yPs9Qb4WXbdsKTpaJWU0QajatPYm7Hl7LrkN7mKlPMFGf4Mj+NmEC5TmYsPdx7potFPIFwtgj9g1aGtqBwQ8gY45ii2GmZqGYTchIsEoQ6YS2Z+PWQzJOiAza9D/172+xBi76m45IBilVqHXi9J/0hvVbNv1XcPfe+2hFCuKAJXk4e8Mylp71gY3aaCtlX3S4gLHX9/Cd/7a5GgkaoabaANsyjE/HJEbgx5qmbyi4DkHiU48jsp7AGEMYQxhKbCGYPhpz5ubNPD3xCE/uDchkoFxyGcyNsGnlatB5lo+M0FvppTdfoaeYm77s9NPkHY893DvdOoB2D+KXmjSSNsQxsS+Zmh1jOJvFly32zIYUK0s5uKfOnK6zZdNyCr15bGWTL5VotVuEQYslTh/1Zh2Tj3AyFgKNDrN4QYNEh1i2QSLRGmwpUTKi2tAMFNfzwoveyMWnvviFS5eM3gzaImkNR/70lnTTICPZldsLEEYkRhynshXdIV+cVU7pkFUaxZvavnxBXpzObARgZfLjNnEWE2fSEJ9OAC7afuDRB9++df2GG5TsAH90nJFu7y67sIyo9jRRe2LUyVYwjb0XdtiI8ng4uzBpnuNxW4YFi/MzBICdr4f1Axcrtwix1x+1pkBY2Lmh+42Os91TTwowcVA+a9u2z/zkP6/7/pe/8z8P3/PwvRf9zZ/91eV/+Yo3/WJ8ct/zJ6ZmNpvE6+vOK4R0GnFj3/Ol5WIXlt5ldEprPtZfvpiA1LGa6tT+LFN2nzJaW0ng9WvTHBFou5K3vKvOv/JVV51zhbrz0Xv+/uu//sLr79/7U/JFKOZd2q2EJNRIIcCCJJbY2sHNuAS00XFARltoZdA6IQgNduwyNDjMTKuGJ+ssXanAJAwP9RNFMTNz9XTOYFrMRA0ON1Jj5T9//QfsnYnpGZD0OGVG77yTC89czaaz1jHYcx4am6bXZvfkHA8c3M0Tj+1mZ3KA4b6N3PvYAwz2gsxLYgRGGHTYZP2AIsGm4UUcFQISKNoJjlZMVCPyro/KOeTHbqcwffu/MPDcd6aDKxWijTTSCk983rX3rPjdq87KuyCMYVXOcMZFb8XYvbu7rUKXgTH29C+uP3x4Bw1jM16PkCIdulYbBqkg1DA3AwPDGQ6Pt9CJIIgEUppUPDQHjVlYv3w1q1aezO6Jnfz1i57H6Iol9OcKRE2PIJxi2mtz/54HCY5MUU8mmGl4/UsH+mgf7WPXvqcZXq/ZclKZFauWoaMirsoyMJWh3OewZKjMRPUoOlEsWzrAwYM1HrzvMMuWV1ixqo84EmQslziIsF1BWWXxPAnESCUxToxlwESKOInmMWONZkQhM8Q1571LX3Xmq0/vKfc+iW6OxN746enqUYUp3GeBVdBdwc+DWU1X/mykmFc2agshcPtOxB+/h1Tt2xHjGW1Zmfz4j3/9i/8eXTp0Xz6bmzw6M7N5bGJy21R1ZuuTe5/s33v4MD/6j+u+gYmz6b2auEIVxmRhBcZA3JokWxkimt3/B8FH5lkkB9bxh0H3gFh8avizey60Mr1Efn2lX5/Byvei3N4njUkcRPd70hcVthvL3Wxm9m/+/J1q154dr7724++9+dRNJ/G+N7917VDfwPYoaCxXsrtpsLyovu9yO9OHcip7tA7KsACdEItIysfEc88DoLUtOiEboqO2ANBRWNThxDYljTz31JO/eO7J13/6l7+/7d++dvO/XrZ78n7KZchJhyCI0zVQxxnoBW1QQAReKyYKASWpZAawnBJT/lHCTItyFpIoYag0gLQkzXiGoaU2GkOtqRnODLHSXs9D+55gPJNQWaXQdkKS9djdaHDLDw/g5tKglQpZBpwKzz1jG59+yYVMX/k8ar7L8MjGmz/7P9+8/P5dD+HHYwTtmEYAtgWtIKSUH2CqfhQTC2RgaNgR/dkcQSSoZGMyCvxWSH7v9W+XA899h+m+r0LFxhhZXnvFazaPjjzdlxkHk2HzyjyFLddcprvvffr0AODp7V+/ytMpK6HeAGUEU20IOqLY0IClJJaUHDrq4QH1WcNgr8OSoRU87+RNnLJ6hPNOWUtGetz7SMI9O/byi713Ml49ypEJD1wYGJGUskuIS0fZfFIfy9pFMAJ7uWDZigt4dPsuHnn4KAbFUF8/PaUyldJyJmeOIkyGvsIwYRTQV1EUexP696/nsccOMlPbzdq1vRRzBYTUBH6EkopcxqHZDoiTmCQO8dsBRgtcW4ETMDsLz1n3el77vA+8aOmSlbcQT2+J2kfOkcJudSsBg5HoLjSli/3v0K3EIq2MSRWMCxwPoTGGTP/mW5r7f3Rx4s+tl3b+qNFxNg14dWtPH9z/ohf9+Z++mHIO5uYgMimbT8Ho+hPx/ebSXCY7rc1CtoNdWomQkqg9gRg+cZ+OHhtdOBAWmbH+/7YMz1YttGuHKZb7CBoT27zmLIXCMpRb2YOOsywCQ9iuW40iox7esfvFv77nt5+947EHufOhB7jp69/jwUceevp/P/+lUxyZAidS9qK24uahvF1cgVCOR5pUEz3jNDPaPtbO2B3apBP0TsqOY9KEZktgpOpUIUl7dqMQRl525jkfPv+kn/zddT+97v7rb/kEwm5RzDrEOsHvrKV0KEli0JFEJg5Fu0QmZxFpnwl/D9myIW8LrCRDLp8nU9RUq1Vytk29kdDyE1Zk15Jr9/DbyXuwSxHL+i2iIKbslCkWs0xVJjnrxBxJovGDmIN7PFy1jHsf38sPfvVTPAHrV/Syum/l5S/ediJ/fvGLkNky+ydrfP/W3/Pkvkf5/dQezt64iSMzY+QdRT3SeELjoCkiaQcJ9WZMTkpKh27G3bzzlaa46YaUuCRjtLaEU9mz7sTn4h75FnbS4oSTzoHsql+RpMAQbbRUUoVebe8V+/b8hmYiqLViwshAYpia09guaCmo1jVLe2DPoRozszkuOGMtF25ZzrknDCKVxYEjB7j/wV/zvR9eR5OYKAAjljApJij2w+iJDn1DNr2DecpODzpZgpFVKsUcRtv09uWZ7j/MBYOjPPpwibt//STrts6x5QSPFcNrWTLYQ7NdRwqbRr3J0JIBym4Bd3VI/9AaDh2e5cCeaSyrRjavsC0L17FQjkDrmCgM0InGJAJHKbzQx1HL+KsrPn3L8065/M/Q1TWxd+BiKSxPCaG7qU+dQJbOFs2o7iZsXqbctUV3HbddClk37k3Hrtuz7geC6OK4PX6a27vp20bH2VTXE2eWLRm8c/Xo6vNf9MIXYQvF2PgYr7j6mq8vHxq+7Qc3//D6PQcPXXjSCVuuT/z2YCeMSFmlFXuknVlj/Dmw8+NR1BrVsdcnrOzcMYKjRQTpxSQl64+7IdMbM2xOYg8tx6uNS7/dpmiVkE5uUsdRXnSQ67aTm/zJrb+87iOf/derH9+3m8hv0rdiJReefibP/+t3TZ532ln/YHW83POmEB1UkvY4maGzJ4/1Lh/Lve/6FbrW5/QwWORuTJN37HkIitEWInFTqGqa9hw3x87K2jJ628ted+65W057/ce+9cE3PDn1IEsGbNyCJIk1caCIfJmiJrVCWG2aXpMw0pR6BLmCi9QSK85Ta9bw4oRWVRAkCcLYjJZPJPETHpx4ELei6e+xsZyYbCVPNhqkKcZYv7YXWxmiIOLoWMDzT7kYfybhrp13YSqS3j7DU/4sj+2Y5ft3P0wxD6es7uG8zdt4x/O3kau8gMePzKJbEcHdMfdv383qAegvCXoKhv68zWwzwRYGR1rkmWZw/w3fkid++IYUIiPiLuVn6ehJNA5/C1tGDKw5fYEYJNIYNlDh/u03/OzoVJNGbFNtxigpSBJBEEE7MMy0DT35HK+46GSUO8hoj43fqLL9qZ18/D9/xd5mxNE6JAmUy1DsUcgiDOYMW/LnsOvIHmbr4xR6DFGQIz/sYCuX6ngPkQhQKqa3Umagv8iB3EHOq4zwyL1Z9u15DD86RCv0GO4bQQeKUsFBCUWz2cTOWjhSUC4VqPRYTExkmJtp4oc+vu/h+SGo1J/o2gLbAceFqarP6t5LufaFn/6z5UMD25P2vsuFUIHC8tIWWQUCGaeItTS3NN3MyfjYfJDjdv5iIdRl/oGYRHkrP3S/svPErSPnZvq3frVrnTaJ37t13dof337Dz/9x6dDy297zbx+K9k0f5fLzLn6d1onzj0/vvv68084ZRKhAGyNlqs+xVGH4Punk1+iojZBuVScxJqyuFVb2/mdWCF0T1sK9bh1DXD5+htABe4btOaSTa4Xju/I6AewKUrlVHUd5I8AkiSuUW7vxlpuvfvj2e9hy/lm84cXXeFdf+sIXjy5d9QuAiYl9z5dCxgJtGW2kkDI2kddvoioqv/TOhcnLIlGSOX5hOp+bl3QhKSwcBFaXgwfaQieOMHG2WzUoASYOS0m498qTN4zc8433fePWf/7u5751w11fprcPpLSIdISxDUYLwsigBDiWxM0onIxNswlB24c4IPA1/iSYWLCkbzkrhkY4PHuYce8IPb12JyTPkM8VWDm4hoNj+1nSU8ARECRNDuzxOGXkSg6OjfPk7AP0DAvyRcnAiCQvilSnI8IkQNiGJxtz3P27Wxj81W959Sm9bN28gZETzuGFz/3g9l/c/fjW395+O3Pjv+fAlM/yngKthqLqGRwMBJDb+V0qm9/Vr2VuWoLurqqK5aEHPdimHIXdu/6pzoXRyX+wAnRYfOS+/+VoDVpaE8TQVxTsmIyZa8DakR7e/MKlXHFqD7rZZseeh/jmzw9y88MwZaCwJOVOrlqdzhOU0mRyhkxO0GxMMibqnH7Keex4qsyTjz+Jv3oWy5YU8nmEdOjJ93HoyCEmJ2dYs2oV/aVB/KzH+S8ssXrXpdzz0MPcOznO0HCVgb48vX19DA/1oInw/IgkibAQEEM+J5HKopAfJIw9vKBFo9ki9GOkBqViqi247KT38efP/cvnWaqxLG4eulAJu4VO3PSGXgQnSR9Sej46UKR2fDOv3VkcCDsfXpMsDOHBmDij3PI+leklqu+/NHVUGiWljOMwKG9af8LXb/rdrV8846WX/PrIU7vZet459J05aqIwot1o82/v+bvbTRxUZMqyTNCJa+WWPCizlVeaqEmqELbQwewGlRu+TxtjiT+S5DTvZXg2+XJXsJDEXp+J26hMZU/Yrm4VBpx8H8gOe9+IREkZR2FrqL8ywH9ff/3jba85cmRqpveT//2Fm43R1GemGBxaxqff/dFC5FfXSCE0qJaO59YhQuz80AOYRB7LbuvaTNN2wRyjxzZqIbiyWyl0Uo060W1pWZdWCZ3YbxeROApIGtNbsrbd+ugb//bFW0e3fOVfb/hQv7ZmsXBoNSJ0IoiCdEouJYiMRosQr6GJWkBsyKgCvXYPQ8v6qflNdh59iFhG9A4IMhbEvmKwOIzRAe1onGw5xg8D9u/xMNrm1OWX89SBfeyefIINJynsRKGAgVIJEWfIj2pcKwIxy8x4lt7hbQSNI/zy0AG+99idqNadnLfc3XrlRWdx+bVXUI1ern90x11yfM8d6LkmMzbIYQuTKOYO7aIyeefHxPClb0YvVIV2pngYzTa7VEHl+namY5g0OERKGU/tveOfntj5KA1PMtPWVNuG0BMMD/fx0T/vZ3MB7nhonPd84nEeOACRA4WSYP0Wi1Msi6cnA6JAo/MCywE3C1YWMnmJVFAsC6bUPTzn7HN48B6HfXseI4imGOgLWDJYwlnSw7IVwxzcP45t2bhFTX+pnygIyJxUp9Czgfvv7OHw7gNUazV6mw1iauSzDmEsMImgXfNApXvlJImoVmMMAVHsEfsRMhF47ZAoKvDGyz+979LTXvAK0z50QRJpWwkZpe+XCuct+SkMrcNDSB9MQhiVamCNTKuEheyG7hyhm0xtOlb9blisUNmGXVhK0h7r7T7sjAFLWX6j1Rr+8/e+/eVz9Sm+8O9fnnz1C1964V98+F07Hnt0O+/9wF8/vnzpyD2R7/VLIaO0Uo4z0i3vszJlTNxE68QVysWE1TXzsXGL+Yp/aIbw7PLltLyI/cZyTILlFI4kYXOrVGDnBzuwh9QDLoRIkjiovO8Nbzl/cGD4PvB7MZbn+V7/XKO65ue33frFtt8eFFIkpvsmCRnrYHajFDYqM/CoSbrziPkshfmWYCFc5XgsUtfYdFw8G9oynYphPgIekaRhJ3FWEmdMFBaT6u4/eclF53xo/bL/vvA9X3zPy/dO7aKv3wIb/LrAq4PQFroFSWio2HmsfIZMPkuubKGKbQ4c3s1ss0lvGWxjI0REb18JS9s0anMkpkFsHIRtMTntYWp9nDp6Lo88sZ16Zh/LllsUcxaFrAOhYbA8TK1Zo1DOE8XT1KZKrCmfye79D1PsGWdVQSBbLlEtYfdcwL/ecBsjP72NC7Ysk6+76CrEZe9l99N7+ea3buCpvTOcPKpoeYpo9zffYA9f9sZjUOHKqSsB5AfByh+d19p3Lton7v7q2ybrMNMS7Dqoeclze3nlJYP04PP93x7g/ff57J6FYg4qyxW2bYi0pqYi4oxm69oS+8Zj6u0mjtPd5xscK4cXt0giWNJbYs78njMuOoXKQ2fxwGP3EK6qk0QBIW2WLu2nb6hEqx3iJS0Cv005N0johwwui7jwihKzk1s4eLDK2NhRJvfPUChCvizI5hWWJbGsVLWYGIOJLJIwQknIFRQ+AUIs570v+dQt2zZuuCFp7LpG4FZl6sS1TTcSvov0N2my+Hz0fBcu27leBUYZc2xe4mKaklgov7XpZEs6pRXo9lG6W7vuz5NSBdtOOImPXPvuvzvzlDM+rsO5dd/59OeWmzjKCzs3mQRe/zyKsNM2C5WbtLI9JK1mSkq3c2hv8pR5bY/4414F6/h5wUJ0e8cWFTVHlNQIJWORtLEcgZ3rbSy2IxsDlhTJQDk/HrRmNneHFY6S0Uh//+NvfPlrTmo3a6M6rK+0lAqMSVwhVZD4sxuNtBB28XD6BD8uWHZROpNZHM92XHKTMWmohiBN8e0kP9tp7FqcgU610KUpCbslBCiEjuvTW05c07fjW3/3lU+844v//P7bd/6cwUGJk4d8DziOJA4kSQROJsILIxI5RTUJsbRFhKanLFBSkrEcLJOjXdWI7AyhMISeZGYqxAtC1i85keGVq7n/ybtp6SnWbrCRQmBJQcUeIlOS9C8tExxss2f/0ziUWJ45l10HbmdwRY1lSyxkq4CphUSFhCWDkJEOWeNyeOYw3/nvL7F6RY5tZz+Pj330r7jr3v3ET/2C2ekpmrt+RM/pT19tMmtuQkd5jdIIoW0HZG4Qo1JfiNbaFtL2wtkdr9718E+YaRl68hm+9Lf9nNgbcuvv9nHz9oADMfT2CjYXoO4ZLKmxbcg4AukYVCZhRtRZu3KYo1MFxqbGKRYkoa8RwiNXzFFvNMkVmvT1VRC5I6zc3IsSz+WhJ+6jWmuz1PMxePT0VsjmB0kCi+mZOjNTLaRQLBsZolDyKPSE9C9zWXZkBeNjPjPTLVpVH6/tI5VBSoHrQjYvsC2BkAplwcRMwLKeM3nfa//975YPFY4k7dmNUuUm0Wn1abqy7zToVy7iKHYeLosTnoyaB/rMHwCdeYDpVAlmgZWwGJ5i5YcOBLWdK40Oi/NEMAOOpYIvfPTjL1+zfMWtYXt6ixAQR2FRShXqqDWkVAd+knITEUZbQrk1lSlj/MOgo7zKVBBJe/D4pYE4Lpeh+zXrD20XuideEtRXSimQ0vJ07GPZDla25ymjE3dxMKwxiRuEYUkquyWFCjCJa7S2A689qE1ryLWdxjzD3nQrhLl1CAehstOmm49gnp3KIOZXoilRuZvBZxZFuJluG9GNfsfItG2Is8KkQZqYOANxNv2QZWRJu5U0g0pvsXTg+vd99kWf/PbmH331F5+i3GcwiaI2E4I0OA40Ap/YgOtKtK+IE4kiwbEFUkiabQ+lBLpqyBQApZmaBsevcMqKbbiu4taHfkZlMGZJ2cFxDIVcloKToZBzqAWTtCNBM5gjrOVZO3wOB6buJFOoMVApUrSzyAxISxBlY/JWL9lIkHhtZMFipqq571CbB6+7idPW/IKLrngB6uIPze6667e9ex78AVsf+ucfOed8TWidOELRArBdEG6elD6NZbS2LIV+9Gd//40nxzz+7EVruWQj/Pb2cV7ztSZ7GjAwKKgUDDKBQVdQycBUYJAW2Co1htiA7RqmgyMsW7EODjkcmDxIuVdQr4c4OUEhn6fRiIiCGYaHhgjlIdad0cfI6AXcedsuDu3Zh7BaNBoBs4UaeSdPX28/XjOh5XlMTB/FdiW2ZeN5HjhNTthWRusKfjuh7fsYo0l0hOc3EcYgLU0URkxMaU5f9Qre9fKPvLSUaw3F9amTFImDbg2lN6wKhbA8IywPYbfSGL004Ul04wI7OhgweiEAxch5QdKxm7F5mtLxzbnKLHmQqL7SxO3B9Hel94KSQq8ZGbknaDeWK5V+XUgVIlQgRUpXStef3UwSI4V06lamDEqCCYsqU0Bor39x1d/1Azzjntfasv4vr6MOm0uFshFoyyQBynKw3NKBjrBCC0RijFGWsjwrO7AdEidsz603OnGEMMrNFw9BZpawNhrrhZIptXrObkS6oJwGsd9zfOAFJp0VGBbmBce6tFLVlliYJ6iu+6uT9py6OU03uKUz+DGdSHjj9xiRuFLISMfVNajD5733NS/8xMYVS97/oa9/HF9VcXFp1CM8DHECUhlCpRFCpArU2NAOU1ZGHEESQtACfRj6e/s4Z+1mBnuXct9T9zAxdoBSH/Qusck4NirR5EUJNxNhFXx0S/PI4ztpjZXYMnwW4617yVXm6M25yNjG0Vma3iyWCemrDFESBhE2EfkcgR+yPGexZbWDayJozrL7jh8y1PuT3hPPfwNTGz7I2J3/xYo1v/13veS577dAJ0mcTc9mg0mCstFIZbuN6R03/e/jD/yYt79uK4Wwzteu389te2BkKazNQt1X1DxNZGuUa+jNCgYdxZG6IdQamYAtJEoYykWBJ3ez+cT1WDvWc2DuKTJ5QWMmJMhG9JQqeK2Y/e2D9PUVsfpsKqNtrurfzNNPrOKxfQ8zO1WlVGyStQNme1v0DxbIlm3GJidxHZeM7RBGIX7Yxs5EZFy3M/jzQcQgYpIkSHFxXkQUObz2/HfzivNf+F6i7W9KalFeoUJQAVhe13lojIyM0baQnUrAGCmEtkHG88PE+YyQhTQng7YxMupi0+dbCHNMtGJ6M2iNzPQ+aZIAEzVHhNu3o0sIN0mcxbY821JBrOOsTOP8opQRkri2m5nVUZw18/MNo4S0fCtTwlgW6LAoVBaTNJb9/8puXagQ/rBgweiwaFk2kLhKxNiOg7KzM6aTgGSMtqWyvJl6feUPbvnBzWtXjP7suWef/z4IyiDj//nB//728OGxzW/+01de3ttT2aOTTp8kRBK1poaSBKS0PY3Xv5DO3DVWdVl1x6Y6d3os1eEtJkbQgajICGR3uquN7ka+JQ4mymOivDFRHlK8dfqD0/AWQeKYxMh4bt/zrz5/61fXDn1x07u+9Klzn5h6kKERiWUcmtOK+owm0ppYJiSJRvsCIUFlFMpYZHSJ5QMD9JR6sXIRXuYgdx24n7bts2JNBq/u4yiFDiWZnE1iPGZnmzRrLapzHuXMGlYOr2Pv9F0MrGhRtBxyyiVjJPX6OL6nKTm9ZIVGKZ98uYBlJJneLEUrJi9aFLLLyBYvgMTg7XuCse99hdJp6+m/8jL0U//zdtV72qdwCmNRu7qm7sGgbiGS1pAUJk7atdGZhz728pdf1c+e7U/w8wcShtev4S2nLaUV+Bw+8iRPHq7hFiFXsWnrhCBJD4ZVA4J94wKNwQQGNyuxbIOTkejCU2w9cy3FnSew4+AOChWDjmEmqJHN2RRyGaq1FgkJQ8sqZAaeZNO5ffSOnMy+PZM8tfsg2jTpG4iYq7UYWO5gjKBd9XBtC4Qh1jF79zbJ5yUKmzjRJDpBJ6kXoVqPKFnree+L373njM2rf5a0nnqpMDJOA1sWr+C7Q0QZp3b7xO0E2NpgwoUKtXuDdR9kC+7D+eADsyiTtLPFWShqU02DdEoHdBySRI3lVmZgOxildZy17MzsvY88/LZ1q0Zv7usbur8T0uMStwdB6F/c9tt/P+fUbZ8p5PLjiU4t2xiRSCuLUgISv1dYGUwUuizAXyV/EIo0P0M41ru9mJ9mdFC2bCd1B0qDsF2kcqvdN0VrbVnZ/PgjTz7wt//1w++N/tfHP3vP7ff+7l+PHD1y7ombTrzuvOec/743fPstP9l24qnXXPbcC94Tt8KilClpJmxNE0di0anVmb4uToESC6lNslsBdNaLaQVglHgGK18FCIf0Q7Q8tArBbpG4VUxQESYoY8JiWj0kDkR5dOIKAVJaXjx3+LwTRgtjP/jYx6/71xt++Ib/vuU6XDeg0u+Q61WQOGm1oG2suICJbKysIJtzsbMJoazi6QO0/SYZDUY4lAsCxzXInEPOcdEiIDQRUSvBb2qOHvZZM7CBob4V7Ju6g2y5RTmXw4oMDjFa+2gdU3AHyEmNbbUpFYsQCcpukX4nplxcTXb5n+5SSy5/HZnh+wCy5/o9jR0//Mn2//rLc/t3f5MNV/8JydjNX1erXv68Vm16y/4aDAfj5KPGcilEHOz51NNrRp7k9ltqTIabeMkHP/ntwY0XvhOVHwdtRdWDF+199Kb/vfeOL1YOTO0izEDL2PhRRKJhRZ9ibFojMMjEoBKBjg0kgrZ+mpUbltJTPp0HHt9J5DcoVzTSCnBMTN7J0mp5TM8kFEOXjBMyE86ydusAy1aNcuSQz8z0DOOHWszWU8+BrcCyAlTqHUBZEq9uEEQ4rqBYtvEjn6NTcM6Gl/I3V73xur6y3xM39l8qUWHqx4G0JehSvi0vvYZUkEbHd/9neZ0EsLgT7aZMt38XKe2oGwXfBaQspER3VI0d49O8mxhtCZmZjUIPHTZHuiRynWhLZDOzt93/+/f/+Qfe8f6R1Svx2z4EMVrHNNotbGlz13d+8NGF0j+NlxPSSYHBOsgK5QQmbLkL+awskljPq5KlIPU0WH+olOgmPeuoPYi0EELo9EBwkJZbW+jR0ydzlCTuta9+3Z2b1m789q4929/wr1//6tZvffLL9dFla256wzV/useyOxl6C2EpVtiaSx/o3d8nj997LgwM59/AxWqv46PqTeIKorzRaTWAifLosJj+c5ztRH676Wkt49RZZnmgwjQKPE2JVkpGSdvvydpx9sNvuOZTF550xuX/+I3Pbt5x8FH6esBxJSpjUuJQXE+hGo7BTwx4qVvPcSBjC/yqRdRM0pbOFhR7FJFp4boarwVHD2jyssipo5vBafD4xK+p5C2yroBQELVjfBViYkl/sY/+XIhDCzdTJmPbZPDpVR4Da96MPfoXK7FLhxe/V0i3VjzxFedt+7vnXHXnJ678iX/jjzjpau8iWltePTPbdMdbUGtPYIXtQWvqvvdbtf/g1t/VaLqX8rIPf2+lcksHE40jjLFAoCqrbt1wwV/3bDj79SM77vzikQfu+mem9RzToU29HZOtaIpFxeFpgdYRIhYgJVEbMnmFp4+QG6xzyfPWsP2RGkcm9lNeYtLAr6JHJifwm4b6dI1S2cNEMD07Rt9gnrX9sEk5zIxnqLd9vKYhikOkilLgaQL5jEWmoFHCgEiYqfpk5Ure/oJro6vO3PYZooltcSsoK+E05kN75iPOUgCPSP0xNjJxSeI4HWAl7sLBoO30cEgr3TQ3NEUNHhtE3L0/FgR2hsUhKx35vZWbjHyfJKivRC44iCHO5l2rtXPXzvx4XMdreYQ1n1KlhDYJ64ZWHBO/SAdmI4SFMTpNpLPzLUzkPhsiSRtjidTkq/8P6vIirGkSVIRUgNBKgrJcpHIa3bi0Toy7K4y2Dh4dO3dsYu8V61etuemy8y+6aOnQ0rum58ZPO3B0fM3KFetvPDZ5SdtBew67MPysaOj59Y1ZyFz4A8gXOT9lFR17KQvroFSXEGfTgyEoozuHw/whsQgKI1O6E8ZuSenWTGJ5SW3qpAtOW3/jGSd8fexLP/zfL1//8+uYbUxSLIBJbLROUn28B0iJbaex71FgiGOB3wKtNbEvaOqQOEltwrEPmbiX9UtW4CjBjL+bMJqlUhHkpIUKQcY+WsLsnM1QpUAlFyJVm2wmQ05BJphmcOA5DGz+8EdU/9n/aECKjjxZiFQiboyROg6Lmb41N533wZ+98Mb3nPMTbvslJ13mfmPPo3O0FLRMQPOxX40O5r76Twf3VGnK03nh+25cLpzieJJEeSFkJBCk/EBtJUmSF1ZhcvNz3yNGT7z6ZQ/c8u4bHnjsJlQWAmkhpObEssPhaai1Y2yjQUoSy2A5Ei0a2OXHOPv8lRzat5H9hyeZm5olDGNyHiipkVKCjjDGYm4qRtAkV1Jk8x5WEXIyZnDAIdEaowxJomnVAaOJ44SZuiGJbc7f/CrecNnr/2NoQOikcfh8oY1URtvoxEm3Ud2nq8wIIWOB0zDCyHTf3F2Rd4J+jtXCzM+w0plC2hYYupqEzsGyaM27kObUGTCKlAyOysyFYUjk11cKmf6e9D6RMUJG//OpLzz+oue/+MrJ2Ylt//nD7/zgn9/2vlKzNbvhX7/6pfvrrdZQtq9vh9BpxZu+Dgk6wSQBQqoQkzwrMm3+vuu0EfNx8M+qQeh8p07iDMiOaUMjlUIIy0v3/OkJB2ExY1v++/7lH3n/F/75ZyaMITZ86jtfe8pgyCWKlzz/qn0kYWkxSj326tiF5TzjTTbdN3Ihi2Eepnq8enHRoAZzHEfBLDKSCKExKhRS25jOEwBtQ2ct2Vk1pYOesITwe5GWJ6XdiueeflHGycy+41WXf+Il5589+p8//eE1N//+xzSjGfJ5gTEuoWeIfU3LSxAabFeAJYjiGBOBVxVkMhJVKjI4UKFQ7MW2NV58lLo/QSabgl4LyuCqhMCPaTcEGSvDkopDT7GN69o4OLhBg3K+xNJN76Fv/dt6UZma0WFeiJQxYczihKtO7kUc5d2eNTdd9Nav3HjdP139UmvFz5hphDQMtJVm10PfZ8Wo4YkdOf70b7/2ZsstHo6jKC9VF9M1DwmNlRLaoKXWcTHbv+F7513zE7Fiw38/dt8dH96yZ+IgbQukG7FimWRyxmZ2Lib2E5SVhh9KpWjXDKG7l+WbsiwdHWJyOsehQ23qU3XCMCaTT2g3IV9OyOQtZmYiWu2EbE4gBUShoV5tgQTHFigkaEPbTwgC2LLiebzyolc/ftrGlbcQHDknrvq9KmV2dMRr3cMgbQFEWm6HZlF6eHeLZtLQH93dbM3b8rvXolwc99a9BudbhWRBhtDFt8+3DEoIENJuhUFAHDRHhJDR/DYOu5XNl2ZWrxi5s1goHfzez2/85S9u+TkvueCSt59x8ln/mMnliJN09mHmf5bQxgh0HGKSsPMKwmcmtT5ThrhYmLQY8STALDyxkzgsJXEAOnHjKEIIC9PJvlso/2Vca9ZXnLBxEyeesIl2q51+rwStDU/v2UOSZtUnadmeWjyT0EMo+xkJUccnYx1DtRWLj7ru9LfzveZ4fryMjZCxMCIRyMgIGXUqiCR9LWnC06IQu3gB+db9mUYqISMdJ66uHj5vxWDx8Mff+uYPvOkF16z4zi0/e8tNd/+IieYBimXoyytMYBM2DWBjORbCNbiWhRKCjO1g2xJDi2YygaV8jIF8Id3fx35CUIdWAPlMllxe0VvSEDeRIkGGARW7zIpVb2DlSe9+eaa04XvGhEW0XxbCbs3HkxsjDVILKXV3gKSETnTUWDZ88oXvHFh/3ku//ZM7OPM5GSZ2+ozPJGSWWzx2IGJ47ZWUl6+/UcfNEWXlJjVSyk7qcXcvLzoViBCWZ3RQNhi58pTXnTi8/tKzdv3+83fv3H4d+6pTNK2EwUGHSo9Fs5HQ8g1hnLJ7rEQjhaRR9TFqH0PLbXp6CsxMlpieialWA4J6AjIhU4zASGYmdbqfdyCXF9gZC9sWRGFEvZ5gEsnmNRfy4nNfceD8LSd8HWY2J81DFwgDqeqwAxTR3c+8u5kSoRGphbkL4UEsRKAJschf021fxQK0Z14cdzyC0CxOVV0cONSZI6TSe0sgI5MIdBxUuqFDnZtRh3Fc/MqNN75l04YTr9u8etWvPv++D99XKZX3/fiWn37/R7f+kr98+asa6Di7GHmoE03kB1hJhNbaikIP5zj5/zFt9zxCzWA9Yw3ReQTPY5+MkXEUoo2RYRAhtDpmfymkCkwU5TesWvWrX/7nf1+3dNnaH0NYTGEOUR6cxkPb7393IZed0VrbzBuVtG3iCLn4QFjgOibGdFKYxKKn/yKPQyoAkXH63y2Ohk/nFKJz84tOpmM30i0t08gsDuvszis6cwgnHc7ICCmzaWVilEAFSlqeDlpDOgjKq4aLh9//hte8481XvbT/Z3ff/sGf3/Vzdk08RCS81AOhIoSdcvtUViDRtANN1DJEPuRcKEiFAMLAYKOwVfqk68lZFAuGjNMkCsCKYbBnGZvXvIRVG/7sbYXeU74AcUbrxrI07k4FaZUjNNL2EGhhoizB+GmEE9tIqmu0bg8arW1yIjnneRdzz7/dwUwYITKCqSlBuaCpNhSXPf+swDRv/jpB4oCMlVU8hLPsDuOM3IMqHzDdE9pE+e6DRAA6qa+w8727tj73E2L9tr+4dPfDX/vl9se/weHpgyQSenugImzqTYnnG5I4oVXVoMDJSabaEYI5smVY0WszHHYCvS2JF0UkCVQKFkEbEq2x7QSUpu1BwRpg25bncsm2yx8/Y9O6H2C1B0374EU6ifKya3YzcRaTuGJ+jX3srGr+2jhOvGOOTV6K0ofM/BA8MalV/BhS+LF5Dcc+4Myx/LJkfiUpFSaJM/PEJITWUW30+Wed/Y6J8SPfevixR9/yvHOf9zbw+tFCP/rkE6//+7/4mx+U89lpnWhr8dM/iRNCz8cOQ6wkfZA/OwDpWZSKWptnzWbo9iNCWp7RGpBRFGkwAUZrW8yXKUInkd+zYXT0ZqO1HTQntoGMOiVYYoy2T9284QajtZWEYXGhtO/OBeQzHJaG48Ub3UMk7auEMDItYuRCEKforosSB1SY0mbdWjoniLOia4/uehtMWEzXSWn5OL+KNF0xU8p6mP9wRbq9EMLylLRbSRCUTTh2Vl8lM/vaF13y7tdedVm8Y+/RM+56/KFr7nvyXp7as53ZmSMkMxq3kKLEHAUqhpwC7YNvEnoqkmxWo7TGluBkwIpA+dCfH2H5ijNZt+bqh1eNXvxWNzt8H3j9Wk9tFTgNIZx6etElLsKtIlRMOH4q7Sf+DG//pejGcoSMkdlppNMQ0vLw+f9Y++/ouKrrfRx+zjm3TNVopNGoW5ZlW+7d2MYGG2Ow6SVAgITQSwghEEIICSGEUEJIgCSEGkLoNXRjqgFjXDDuxk2WZXVpNBpp6p3bznn/uDPSyEA++X3X67W03CRb0tyzz97PfgrGT572Zm111WlfN3fBpVAIQmAJG4GSetSMqvuI6Ik6cADc9AqrZy603RcATCdy+RZ4pjwJV8PbIEqaQPcLYauEEJtQKSuE4ec8Ve0qKm6euvjWoonzr5rR2fz5XU27X120v/Vz9Kf74KaAyw9YBDAsAt2ksLIAJzJABUxTgEgcTOYglINzAZZ7ZDTbhk0ApgBuWon68lmYO/4oHDFh5uOV5YEWiGSN0Hpnc4NLFFKWUsDZHnFJgBmgeZ8Nago44anOnM50AmY4YcVMF2AGoXLaISU5bzmSUtYpvkwXBR+X3zzkwoTNYQQ/ly2af6ZzlOURIbLDZkTgeeqyEJQSpgvL9I6pqVr/++tvkWGnqkxtYLzIrQTOOeH0UwEu2dlUlchbGApHy2WbJoysAZdlQtiGn1v24RPCN1aPeX5Qrhh8k4cwlF4reXs4F5OEEMziAsQyHM41GamrtkyH5MKYE7AyDOxRyzQcSiYpjIshxHEOFXyE5HlYQ17YduXHgrytWgGKK7gkhshJzqYBsNwQtuK0UqbX+X2OpTjEWrRVB1jME5kEAynUPxwuxc51EoJwOGGgNsAMbgLcjNdTxoxJ4yo3Thp33suXi4vi0YFY48GOA6fta9mzvD3WhEi6A8lUFOl4HIaZhLBMSFTALQj8xAWP24tibwmqSkehJjQNY+rmvFpeMelZt7dyo/N91Eo5750FSFlC5HTOmqQIUAdBXDEY7UuQ2PQLaAeXg+sAdQHMGwFVkqBymuRuP84FVQJl28uqJ522dlcX6uuBYEiFnjYQKq+D7FbjIpusBahJqJIAJE1www+eLYHWsgxa8zJIwXZ4pz8K7/RHCHXFBE/WEpK/QOS0EJaL8/5JTJXTdZNOPbtu0il0Uap1WVf75us62jfN7OjajO5YBzK0D7qcRTIDZLI2BANM27GlkxhgcUBPKQAPoKQohMrq0WiomYMxVRPXjimv/SwU9LdDypZAT4yyM5EZEFyiYDqFoE6sIOEQOSs4AQjkRkZRePEICpHfPHEJRJJIoUgp9yZI7v7JPX+ESBoEtcQQlye/uh8p3R/hmCRGdLusEFcAFwVkuxzPhhDbNA0/z0ZmMMYMQhxnMkeBHGt0gP6cpYBwLnEKYltGFrpuAJyAWxZM3fgGZuCInEY0ADmgsAAF/TbqMpW9PZZlAeCSEATCtOFkOQ7rqEUhsFdYXHLFgg6l4xYmNRNOCIEQ/NuwDYwIthCF7RuhZMS2oYDDQPKZjtSRQ+fi3yGoKQiVnB0n4UJQy9E25GWqwiEXcMtNclLWEdkQxOl2iJCyztfu4BOgTKfU8BPKdMGZYVvpCoGeuYQqiVCRuz80bcy7R0yb8KITec8MTRdUNy131tBKLctyA4RLVFBVltOqGmhxqd4eylyxnHceA7JBzvsnCUFN4hxqK7c6VYSgFqGeCKxEHRLrf4vMrrPALRDqgZCK0iPSipH/fCVNCMLBpKy3KIRsxhH9FBUVI5JMocgbBCRqcqoOOtXZVh3QmFogSkIwSQM3vcQcqEXsgztEctuPEZh/J/FOfB7CViEMP4iz2qWUmuC2aov+SYQALl+waczEk34wZuJJALIlhpaqSqZ6Zw/Gu+cl0oMNmpaqNuwsBZUgy6omSWrc7fJ1Fnl9XT6XkvS5fZ0ulzsKScrCNr2wEqO4Fp3ipCATTkFsx7DHVgm3FSEEI3k9AncOvLPjz6kOOZdAmD3UBeYObR7dF8NEN+fmJ9QSoBZx2IKWw0XIdQAoTId2lJBkKEI+z1DM2aONWJTlOlshqOACJGc3MJThkOvAGZOywyO883GMDq04WU51yXLFilmmDsu0wMFgWxasoRyp4QyGbwlN5hCg0rczlwoyrKmSMHUDEITbYOCmCW4ZJlpTYAAA+WNJREFU/twsDkFGtvlDYo4CUOabs4ojECGUQdjmiPyHPApLQGxBuCzEsH688MUbDnrNYQOFL0yunXO+Afm9bs78EgAo04mQNJHvJHKeCkTYqoATZjrcJOTmMweHsAnJqyuJDcGMfD3LG7Y4o43p5bpgXM/RsanzArslOe1W1TionAbU+FDLmts5CxGv53a8Pt/OEsJ0R4TirHYFmE5EHvRyxZDaci1in90uRBaE+QDqMoe0+lROO6QaSXN+rSRAlWR+s6LIjuDH5RJg8MLUGdRiF8C8PaDZEmc1bFn5RCKnzTW9Tgus6kRSATtWjb7XHkK68UKULr8MzNcJnqwd2vKQvK2d5XLAx0SdEFwihHDFzfRSd/UXpWU1axweiKAO5mSrDieEyw5hLBuEnS0B10K2ka6ALhi4E6NGiZIg1MEG8oawEAB3xlHLoRVTU9Acc1UQm+TxJJLHDHJtfh6LIcwQYLozKjADQ2ODY4xCCDN43iQlh2MNA9E5TCG3mRhBACoE7/IGrBAMoFauWwWhjolqPidk+N7LYxz51bqzkieH6yRyCVG2lYVl2wBh4JYOjv9ToZBvXbhUWAwK8hiGRgYquQYs08gxrSTohg7LypZQQi1eKIwiQ/LKYWumEZl3eZmocysTQi3CVHBTG1EoSH7lUnBLi8IQmUIKc64oDXc01BxSn+XJRxhuqSCYTgggiK0KQS3H+85ygVhup7NwPB5IziIL+f+j4LYV+Y5CEA5K7ByvgkHYTAwlaQoqiK1KYLog1DlU4JLg2RJYmbAzq+YLFDWRE6yQ3KxKiJLM7aktIeiQwxERtgrqignOZfS/+RqSO48GdQPMA6fFl7IA08VQEZDToPlfq3HCcoQyQi0jmwUjAGwCW2eQOOBiHGBFrWCpKoDL4M4eHITp4NQLTjhhAITlFtxyg6ockCky++fB6NqJ0AkXwzXmXcJTVQWvaW6AtVUCy0VgFIGbXm7lqeR5TMdxtoLgEiG5A55bvQHOBoU6XAAOmkf7qQWqxgkEhW16cxJ6TiVXzMkqMPxOshg1ASkL6oB4Dl7A9OHukukO4YgZIt8B5IqDw1rMFQcHO8h3DWY+Ip7ki8LQlidfQA+LNxhC+AUTBR4JzmhrgMnuqIOkFnTaQwB6fhuYXwQWXLYi18U6s4dkGxosW0AQBtvMQDAlf04ZIf+1KhxeOr7B+gFTi1ptm0MIWyFMhW3asPTEKKfC5ruC3CdYaJt+OGaAkcatIIRTxQdupkcAh99Yl1KACGqR/EMguATqtG5iqBWEBJr3ZzhsbgM1AWaA2PoQf2LEysm5jXKEDrNgZzkiYDb3z8kEgoI6raewsiU210KEKkmqFrUSKqcFt9wCtpJrM80hw80hEguxyRA4lXufPGsS1HRumNwDJob/3mFyymlYmTD63noVWkcYzA8Q6gSWESkrqJIAUZKgkkaInBZUyjoFQUmCyGlB5TQB00G8PfGWXrBWx7SkZjaFO8kg6Z0AkTRC1bjT4eUOKrFcIMwAZQY4M5y0Lp07uC6RQP0y7AwQeeVJlBx7D3zTHhc8EyZDeAwzBJQEgcP0E7BVQp3XjhayKiFonjRGYHqdzo2aBJIm8poCOIxTQiQNRElyI1VlpHpnm6nYBEPX/ACBpHijsifYJLuLD0iqawCE6YLncAXBJeHc9PqQ6C1PAhJ5P88c/R3UcgBFp0A4nQMzSP7vhl6rPHBIuEMscvIWndeS6c6zkGvrRS5GPifeI6Amt/UAgQ2menvybMOhDoB8M2Ep796cHzeG+A/OJS9bRhI2ByhzwTLjAHXjvwc6g+bBPOlbA14JGdoyyK5AixA2hKUXM8nlpOdo8fq8KAgk7zVf4HE4dKvnq1l+3AecuU4wCGpSxQtuJvMm8fTw9NwhViO33JZt+G0zE7YtvRgAmKQkFcXbzSQ5DZHbKiBnfkkkjeSMV4c8FnO6hxxmQHOtFxXCchNwWZD8Q1nAcMyn7zgWVVwIy22bqSpTi9db2mADN1LV4IafSpImuYJNkq9iE/WVbyaSGoewlbwZpzPWcAngVv5zcb53XALyK1BnLiX5AgZJczotwQCbEaIOwkrUofftl2AlVCgl+aBK0wEOh9/I0KiQf1OSIEwXRMoS2deZGbDc3Xv3gacBKUkQtDygcKPrYBN4sm86dbtiwgZALDe46QVhbhBmQAy3z8OdQ+7wUo8sYAPRD26CnS0hgbn3gqeqnC2Eo84TML1EmF6S874sYAnmrMYEy93EhpPb6dyyYrg9N0GYQYTht7SBcVb84ElmqneWbemyELnQViFgmfGQloqHQOUFsivQqvjC21Rv2XZZDbTk22rk2u7hDSDTCZPTQyMc5xLnzp87I0euoyDMgCC2yBcAwnRn9UtNwS23nk1VWaYWEtxWQKnFmBqXJFeMSGqcMDlNcuvJIcYioRa3MmEhOKji6xJO147D4ttBRnTIwyGyQ++XK26CWy4zm3CCiCQVVjIDooRGdmsOgAhBBM+N+/89qMU5yM43hineHpsLWIZWylQ/OAfMzGA16Mj2fWjHiuG1YoGhpANAFh44QrjiKYYW3YtCFN8pHrYquK1w2/Rybvi5ZRTZ3PQKbrkEt9ycG35ds9waIVxRvD2qu7hZUjwRyqSs4JYL3HI7hz9PKeUSAbUIJQYo4eCm1zScfAhJVpJOe5kNCmG5CaEWcqm6EIILzmXbSoes7MB4U4s1ciNVLYTlAucyIcKBODmXuNY/0cz2TaODB05j/qr11Fe5kaq+TgHChxBvSJpDj86pLIfwjuG9NvJ8CQyNKjaIlIWthRBZ+RyslAqpSHdeSOcGA5HTYEoyjxMIIqdJblwgVE4LygwQOS24oFQKNu1d//pb/V39EMyxMqNEAoiKeH8vBvdv+3HJ3OWXiWyizrkZ8wxPSRM8J/ghwzO2c3MzA9RyA7YCqVjF4KbLBVESpGjy04SnK/JdktP6StrQuhd5fUlO6p53uRoC4iDlAT1CmC5s08vT3fPMROsyK9M7nlsWQGQAFCLfj+dETvknydQG6vT0QF2KHTxRdgVaFE/pHtnlb5dkd5QpnghlahygJrdMbzrRP0nXtZCq+tvdnmATk53Rw7k4nIJEQLig1CKEmoRIWSEA09RK9Wy83tQzYc4tN2VKkjE5TQTh3Db8JrcVYukB58+VJKFMB2UGEQAotWwjXcFtG5Lib3e6ogLVb4E56zeA9xHYes7azTa9VjYJLgDKFBjZBGRvwPzGyjFfFA7zRJC+m8qY891zFzcz2QvbSFfKngA4BywthmGGX86khByWEQlBiSgEG78ZJSV7yxFv2wBuG34IQbkw/IJzWQjLLbitcO5oJHJhmfYw24tahDJDcNObzUSnZDORGUxS46o7uF91FzczSUnm3JNk5xlRkuCmV9dTVelkZGY63jNX1wbGAVzyeINN/mDNGq8/tIvKalxYWsjMpqosPVlrG6kq29JCwtYDDoLtgFSEqDpYzqEmvyKlxHZGCS5Z8balNNU7i7qDTdRXsYm4Q7sctWAOt8l3RI6hBisUfA2zJZ0DQnJVH9H3/wkr5YXk15zbfujQZ51RJ4cT5NaMoM7fi9wBFqAWlSXNyMTr3/nn39yCEniogFehgDDRE7FgUIbWj59TS+aeEQHTA077Ti0IWxHcVh2so2CmJtSihOngzqxOBJcFtRUQRSbx9TeAEQ7v+P+AZ8LDupI8OY1wECXpdJpOgRC529m59STN2c4YfqEPNtiZyEw73TeNm+kKB7Ny60SyVSE4wCkooaag+aCTgihCiRkMjjO4nk3W6tlUNaXUZJKSpLKvyyKeiK7rgWwmOsW2TC+lzKCM6bLi6/L6KzZ5A5UbFbWolUmS5owZToEwjWyJoaeq9Gyizrb0YgJiUyplKXPwjjzQTYbGCqedd4R3eZdwQSV4e8xMdAoBAXMHm4QYtlEbKgx54pQYuXUjhRgCBCWU6baVLTH1JAgBmOzSDS2uqmpx89D3NY8Z5rQLh/srfif8KAQc2i6T00wNwNYTVPUWO8y6dHR4ZSm+hSOdmwfziHd+Zsq36XmQSfKUp61s3GsZqSpHsZV3Q3KAmjzngDjIMRvGGmiu9SY2oZIGYXotPVGnZ2KNhEhZyeVvd7kDLZKkxm1LD5h6slbPDozTMwPjTCNZa5mW27Ytt22bVMvE58b6Ds1VXEVJt8ffrsqES+ASJXmhCpcIlTTCco5PuTGA0nzR4xIhXM6Rlxx7NkotIQCu9U9Ctnc2VTwRuEK7iFq6G7Kv0/kemV4HPTe9grmjRCluBvVEQOS0cxhymwdIGga+uJ0Y8VohF0dzm58kiJIUVE4P3dYF4CGonBYkDyoyXQhnJUWk0K7X775hzeavWlBbw5BO2pAYAUUWew5oGFNfjP2bNmP69mffx/RL58NoWwqqJCAEA7FcEEwHz40PublYDHULht9hS9qqEKaXMJ9N4luuFVKgBWr5FgjLNfy6mV5wLQQzWQszMQpmshbCVglzxYjkigmixoXNJWGkqrkerxdmvF5wyy0EsUHlNPI2eoIZQ7R7wnQ6bFfGBYjNOZfzv2eSnKbUOcy6aXoHYoO1g4nWWt3IghAKKimQJAWyrKiq6la4yIS51b4kk4rMkBVvj6x4IlT2RIQALEMLcW65CaEmpcygVEkQJmWHSEmFHJY8gzFPac4VQ1IAxhvJ7nmEqZBcxQcEdzCEEWZBIk+HzlkIHr69I8OrZW5pISubAmESmKzGTS0dltwl+wrXmcTppnihe9NQLsPhPggjWxFOCRiY4oeWikH1loAD0FO9ELYTAz8CVMzdgIQQTqgad9aTw1uH4epPODiXFF/FJltPLrH1wQbZU7Zj2GTyMH7BEG1UUEG4TAQ1CSFKvhILMN0xDJU02zL82VRkhpbsmQsC5/MUzl7aMA2/rtuqYWS9lm2BQIAQASoE9GTUnxjsnkQphcfjg99f3ON2eyKyJGl5kctwCIetOOKonHiI5G/6XCFjzqjizJ2CCttWSToyQ2SiUwiT06DUBMvhBDlfB2R7Z0Pyt0Py9oB6IoRKmqCeCLSmM6C1LhNKsMX5duQLQL4TcMYBp0OQNJEbHwhxugMOwpniiQDq4MoHfrfmlSdeBvEw+FUbPX2AJQgo42jpzGL8hADSihdrH7kLR1/n/5g3nrWc2IMNDoOT6c4Whlrg1MopQy1Q00u4pIHLaSEsN4jhJ5yaILIsoAcQ33ItgvPvdObybAlsPQBbC8FKV8DSQuCGf0jWbqaqhG25OR92unIIbA7LkuSszRyCUQ5o5bbKc2pXBmpRKqcFmG5ZltsR6TpkLNO03MlkumIwOehOZ9KwOQejFExWQAiDEIBhmTBtG1nTUmXZqJAlRVdkPaAohl+WM2FJygOMkkaZGqdU0hz8wNkqkNxoQ4bA6WF+Qt7MZ/jw5m98yTST3bOp5AZTPJEha8JCJQEhNnKGREx24g8cg5+R2zdCmW7pyRpbT4HKblBJSVqmEZa95ZsLBIBUEMEPpwiTQnHTd0CQHFxIAKD4q5BJRBEsbwAYoKf6YJvZEtAcF0EMA4ZEcg1w2/Rqg50LPcGaz51201kHDVc1B4BR/JUbOdeXmJnoFMVbuTHPEnS4DII5q03BCKUm4YIKKigVjHIqKOE5LQN1klsJBAO1uSSrnEmSZlmmV8sma7NaJmyaesC2LTcXtgphUyFsp1IS6vC1iAAVEkAphOBIZ1JIZZIVsqxUeNw+eD2+TsBWTV0LMcZ0ry/Q4nZ5IjSvyci1dzSnhxDcMYxlkjMv5vfQQ4aw4DJsWxG57sO59QiHlQmDZ0uAvmlD66hM+xIwbw8KbnzAIRmBKklClKSg+VtaToNSSxBqCsJ0Int7GEp3Z2JdCz7++/VvvPTsO9iZoFgxwUZrlGBAF7ByB49KFNt3JnDUwmLc/udOePw3euf8YGCtmHL1TCERDrt/EuE5WTAFIIjtFAlJE8RyE2K5HACScFBqgVtuMEmDrQcwuOlGqOGtEKaXCEEFt1XnMDAdVKbgltsBdZ2vi7K8T+ew8pbbltuysiWGoYVsLiiTXANMckeZ5I5KuZvfsg1/JpOuiCfiYU3LgDq3JCzLRlbXYBiOEZIkSQ7HF8IZpQkBBQUlDJRQEMoAIWBapmqahqppWohKclpR3FG3yxNxuV0xSVIHKWVGnqhECLUEpSYhzjg7MoEsXyzyoPHwpUtBLGOwHVQNgUieiNBzdPN8slKeoCQ5nVE61nG0O1C5kUpymlt6MQrNkSkzrMzAeNtIwhWozKmVbSje0K7h7ho5PK8AUC3IeZT+u8ea85OvdDS0zveg1k+HJAFGug+2nqyRXP4OJ9/RaQUJU5Jasmfu1hcvfyHeuQtljcsw46y/z2XUCQ4dgZzaplf2V62nTIEeb1vqq5j1t3wCjgCXcpgBddxl8voFQUG5DJ5n7hFOBNNBuSwE07N6JpzNpis0LVmT1VLVhpENcsFlCA6Ru3Jy2wtQQkApgUQpCHE6BSeWl+c2MM50lckkkU7Hq4ngoESAUqImE/0TFNU1waW6IElymknUpJRajiJU8wtuOm7KsosrLl+npHh7mCRplDrsRmczk5t3SYFF/NCWwWl5hRGd4jhEO4c8f/uBMgPUKQAiX1CYnCZUHRSSu5/CHQWUpDEYmdG29tk31r74ML76OoItcYbJFTY8MsH6VqA2mDNFhYSKcoY3Pk7j+GO8mDjdhV8/lcWt1u2Yf+LGrdLkK98Uodn3C9nXCZEJE66FYBt+cJPDKczmcLZhjqOBofQnHdzww0pXgLn7ubAVx5Qmn0coaWA5ngJ3chK5sFzC0ou5bfhty/Raph6wTEM2LQuci9wrk6qgVKkAU53YdMNQNS2NrJHNgeIMXAgYluXs1xmD5PbkADgGktvpCccoBIITcEHBBYdt89z/kcfeLMAyvRld9ybTyVpZidd73L4uj9vfrqq+LtXl62SSK5YbozgBNZ2i4GwgCHWCVEjudXcKA7GF41lBtVgLlEANCFWSIrd2zPuVInch2oYe2PLSVZujTZ+huHYqZp77zzPd/rIdtmV6h8KTCTWNdGQGN20oniC4bblMC5A9uYJAvp1cIL6Zy/DdYwMAeIKjP43t6Vsiq+60rLq9ejoGIxOboHhK9tncVnJuLTJV/R2HPrxnb8/utZCLA2jb/CqqJp/4VM3s8xaZmdgEQnKzsZNr55ZdJXuZEkQ2dmA5oZLhjAbEdroZh8RE8msgIigjucBMynTBLcs0LLeupyv0bLoyq6eqdD0TtizDEdwILkmSlBUQhsjdSpzbVORAD1sI2KaNrK0D4FBkCaqiQJYVTqnDSMxhGrkCwUGEgBA2BLdhGhoMPQVKqVeSGCilkCiDxBgYYyBEgNsm1dODtaaWrKWMmoxRS5IlTZLdUebydUH19kB2xcDUuNP2UzNvLAuuhQgp3S2Eg8pTqsYFVRIOZZbpeW6BwxuQsgDArWxQJLoWaF27f9i66aOSrz//HNu/jmHPAHAgIWFahY2jxxE8vxGI6gKNMqBIBFmdIByg2B8H/vF0P669tAJtbRH8+ikTP2h+D0cd8cVp9TPnnuYesxAITXsf3vr3OPN3gEkaJC45mpBsCXg2mHOmkocFbDk/SxAOOdBCwWWnBbZVp6hkS2CZXth6wDazJdw0vbZl+G3T8FuWKXPOc/R2BkZVUEY5Fza1LBtZw4BhZdyWZcLmHJQwuFRPbuNAAOLMDIRQgEhwDEodk12bc5gWh2FacD5e5N6POj9D5Ix0AUoZCKWcUKZT6hQzLZuqMnStlEmDDYriibjcRa2qy9+hqv52WVEHGZWyefISGSIxYUQSM6FM53bWrw0cROn45cPbuGG+AePcVmRX8YG2LU/ubtv8BlzFxejduwadW559bdyyW1VYfdMAKevgFcwwE50LuQXIvlJYRqqaSR5IalHrsMfCt6sc8x2J9G32acOrDOeLcAdHf6BltCWEMF1yBbzZWC+MVO9sUj7xeWFlg4X8Ayp7YJiAZGkgFKCKtye/dhP5eUcAArbC1KJWpagG2WjTCNekfIwcIQByTs2c2KplmV5Dz4Sz2VS1rqcrLDNbYlnZoO3gBCoBIEtKEoJrHFwW3KElC8ElMKYLwWXObcW2Ldm2LHDbAhdOF2XZOnTDgMQkKssSVWUZssw4Y8yUGDModeY4wS03hE2H1CTCBhc2IDg457ApQAmFpLhMRVHjsktJSpKSFITpliWokdWLU4l0pd4TG5/VdOiZNPR0BkLPQBgZcDMLJgx4FQNuVQJjTgcjuxTIbg8kxQUqy85DCgLLNGBmE8gm+pDo6UB3Sye+3pvCml3A/jhgShJSGY7FYy0cO4ng010Crf2ARybwuwSyGkc0loVbIVDdwHs7bUz9OI57bqzGL+5qx/3v2/hgTxIN76zGzMbVmDm9Ynn1mDHLPWVjwIL1gOoFqGxC2DIsDUI4gjXCOYSpwcqmYRoGIADLpjBMAZMzCOYCZBVUVkFkF1S3b1DxeCKy6orJirdHyRHRuG34LdPwm6ZRZFmC2pblNiwblmWBcw5KJSiK5DyANH/wifN5gHKnAyC2bXPZNE3ZtCyYlgXLtiEEcTi5hIIyApDc2EBp3kEVlFJOiKQRSk2W6wAopSalUlZicppQSeOCy1omXq9nU9WMxRpVl79Dcfk6VdXboyieCGF5BmqhtoRwyiTNyg426MkeuErGRXIBMHzYSzR3MUEwKilJAcC2NFgckNwlaUeVOxLU1xPtMueA4gvDSEXg8pXD2cjZiiA0Z5f2TQJiHiOTvnvpOPxBnpLaTwUnsGy92FVUhnhPDzIDHUeVMkmD4DJx5lrTzibqxiy46LhkZN+HqY7NKJ96GsLjl11t6ckah+AzzEEA5zKhkuatmIxs7y5wYbkcBthwxoIzN+oBy9RCpqmFLDNbYhnZoMWd9SRj1KTEHeWSnOa25ebcVoWwXEIQTkTuJhVOtiPPkVEYtRWJEq8iSTkaqKOVyPkeUAIBITi44DAtTjmnqm1ZKqWU5wBEMEogMVmXZGZIMtMliVqMOgYbNhfUNIB4MlsyGOsL9fVGQ7HeKAb6+pGI9SMeiyOZiMPU0mBWFrYFpLOAZuZj6QGFAl4FUBVAZoCVM+0o8gLFHkCRAMt2XiLDAgbTQDYLJJNAczcQ0YGimjCkMoLBjj6smCKwoIFg/V5gSztQP6YCmb4e1BQDsYSNSN8AUgkDEyolfN3N8dpnKXjcAvf/qhL3PtGLlzeYaEp68On+DMre7cGYyh40VK5DqFSGpDJIspBlCZAc2QYMUyCV5chmOVIZJ+gVHNA0IJkFNMup/pQ6qkaZAYqiFsseb7Hs9cPt9SJQUoxAqARFJcXwFRfDV+yHrzgIr9/X4y8ORUBshdt6sW3bimnaqmXZimXZMrc5bNsG5wJcECpAIAQoFwJCCEgSA2MSxNCSnznkIxTYpefNdXJCKEKYwSg1KahFqDMOUCZplEoaATNornOgznhg2rbh17OJOsvQQrqsxmXFE5EkT0RSXDHG5DTNbQwoU+NmquUES9fgDo1/dQiDGcZPGCHMsLPx+qqpp5wz4fif743u+QDBuQtQPeP7S3g2WQOSd4h21tPaQCs4AFdRJbLxXsj+qoItAqzDw1n+exz8CDaUGJJ0qt7yzUz1Q0/HqTdYAyF2IjPQWjvE6sqNHIJbLknx9sw9//FKS8+EJdXbw41UFS+wliqkYgphq76KGZHB/SvDZiY6BYQZ3DK9nFtuzk2vZRl+h5xkuYXgkrMfdg3AppbI/TmHrRDODEJzphLC4T/w3IqQC0cCy6gjtKFE0iDkNAGXcwXBAXzy1OKhxB7HhZlRpjMGMOZYhzHFCaKxLUF1TS+O9acq+npj6GjrQk97LyLdEfRHosjEB6AlU0imncNOKSBRwOcC3LLjimRajiErkZyffS6g2MPgVilMA+gd4OhL2NBNpwDIFJAJwBlAZQbDFkhlOCwDULwM9aPLsOCsGagaNRq97W1o37YBKxZQKBLw1maO7W0ccxbNRjDow75PelAVpOiMcWgZHX39NuaOllA9eTE2fvIZnn4/jY6IhUvOKsbEMVms2e1BxcSjICkKDu3di1d3tCDaZ0JVTZQEAIkSCEMgIDkFK2UDGQvICsCjUoSKKFwKYAnAshyrs7QOqBTwqQCojqypw9RjMGyn0HHuFEa/G2AKAWQPigJFFVXVpRWVVWEUlZairDKMsooy+IMBzeX1RCQvMwRx3MBtbqu2KahtW27bstwWdyzTnBGL2DzH7nPoxjlzlCHavQMMioI8hbz2hDIp6xQAh1ZOqaRRygxnpHBwA8okjVFJI4SatmV6ITJhISy3zeQ0ZZJGCdOp6uvK9O09l0kyXMHRHwhbLz48nXlYVg1MO/WuYmv5byokxROxzUyYc1sdxg+YYZuZsJnoBCig+soQi+yHGp5auNWg4hvX/chGQDq8bfjmaMElSpmhFtUiPdANT7AGBEA21gTYptehYA7LRwW3XFY2UedEtQ02OCqxkbzrvKMRLMPvCU183jYS15nJnrmu0MTnCUlVMbhiEFxWcodTOOGtufbfwQNEjhoscqj+0N/DVsBt1SkituIEwAoKziUBy03yIwRsFdxy5YkyhAKMUlOSmCHJksYkhzpsW6Y3mUhX9PX0TevpjpT0dPSg62Abujq60dPZi8FoP0zTgkIBlQHcBnQOFAWAxloJ5QEbmiEwkAKK/Soq/M7hVooDqAirqKlQUVzEQMCRTmTQeiCCAwdN7GkHElnAVezD+Opi+IpkeLwKqsMyUr0d+OzzQUQ0YObMGkyfMx2V1WF4AkWItkfRsnEVpHgrpoeAPRGGL/baMGUCb2kJLr3sZNx+030YXUZgcYFDEUey2peSUFNqIji+FuHw6XjusdcwuEnHF3ujOONYHy49Lo1D3Ruh+aZj5vdPhuzR0by/GWvW7EPr3kMYXyEwbcE4qIEwEgMZRHtiSMRTSKeyoEYGHmEh7AYa64DpkzwoC/thmEA6YSKVMJDKWk4B8LtgmDZicQtZC0ilbAzGDKSyAmkzjayeRvPObuzc4DBjKQNUGZDdPre3uKS6qiqEylHVKB9Vi/LqSoQqK/eXlpbsc3vdUcocfoht24pl2qppml7bcnw8HJGZs1bM28MRmtMhwAGCHf2Eoy8hOZLWEH14SJPCdEKoRalDQSeEmoQOFxiSY6YKYSuESFqic+sSpagSqq98s21lS0YWhIJwWG6rpjYwjlJmWNl4/TCd3uHqUCqnzXRkhpHsguxSoXj8yWw86i+e3Pjyf6MeHl4YvpOHMJJkBPjLGpHq34nyhnmgEpDpPwBLT9YQyvQhZDRHAiE0vx/NjQCkUCw03IlwWw+4ShreZsx1XSay62JfxYyHLZ7zWnD8+5zkprytmfMzdfbiuYKQHxN4DsziliuvZBT5XEchKLdNr+AOAgzCdMbUuCQzXZLlNJWUJBdANpOqGoxGp0R6okd1tXWVHNq3H81NB9HZ2oXMYAwuYkKGc+iLvMCMOoqSiQzcJoBNUORREAx5UVntA7HSaGlNQYcfweo6hEoDSPdHcOBAHxoaa1BZ7gMlHFmuoFsoaG/px9urehBPezB6XB0mn1KBM+pcqCzm8DMT3DQRiSTx+bqD2L3PQt3EsVhYFUBJgKKjaRua1w1Cy6RRBKDIA6QFw7bdNrZ12jjxrKXYtfVrXPbDuVj1ysuI9yUx7kiKWFogkgCKZAuDSRsT6ii2bX4XS8+/FC1bK7C/O4m9vWk8+HoSC8cAx81SMIp8hqZPP0PzgAehUdW45gfToSvLsXt7G/pb96GmKIVTThiFopIp0NP9yFoEMc2D5gMRbN83iC/aI/iqKYpQWRoz59Vj3tHTMSHIkO7vQ+ehKLoPtYFJJqorPWBWCjWjwigqKUa030BHZxz9vf0I+CiCpSWIRLNIDMaRMSwYdgqakUKsuw3bdmxBWoNjz6bK490l4fGVtVUY3TAK4dENCNdUpcsqyzd7gyX7FJc6SAgAm8umZbks01Z5/oIpkHE762NBCc1tACjTnYIx7JhEcsWA0GEnJhBmEOpskmjOU8FJeOYyIcxKdW2GJzwBVPZEuJkJE8qMIV1HoZUhcirNISLWsLwaOeGbnuhcpKf74CoKQ5LVwWxW83vKnIJARnQ631IYcjXgv68dC34Eamat7Vq3apE6/YS04la8mcEW6Mnuee5g3UfC0gPfWE3kHHoLY9iGzFTyTC1uehVv2Xa1uB7J1i/mhqf90PGph4MGF7Zq+aQmMSSiynP5BQUkx0Kd22reMluAWiS302aSc/CJxHRAMNswvan4wLiu1t7Z7S2tyzqbD6L34H50tbVgsD8CI5OChzqtqscLLJ3oRk1IhiwAG25UjKpB3ZgyDESjaGpNgnqCqB0VRmVtCTzBIny9cRe27kujbsZETJ0+CsQwsXd7M3qFjAmLJ6O6KgwhBbF/bys+f3c1DnzdBa4omLZ4KZYuPxJTZtTs9qqDDch0q9mEhbRdzTd91UQffPBVVJR5cMm1J6PYw3Fw5z607duPSgzCVwx8nQb2JwlonCKdsaG7gnjqjT/v3bNlw4T+pg2QU53Yvq0NoRKCYo/A190Ehi3ALRuSSrDzkMCkqihWPfc8Qn4bi0/4Hl54+RMg2o49fSq2vKSjvgKYPk7ChMosTK0JretaMHrcaCyZMgltFTOw8eMv8MFr2zHz+CNw+g+XYvyYqkHiodYCMRj6IfHoph5oadrdPWHtB5/ivXe+wOp39qOqxoPxEysxf8WxGD17MZIpA7omMDCYxKamgyhOZjBn4QKMOiqItgNt2L5lHywzg7nHzQGVVLQ1HcJANIqg20B5mQuyLCGeMJEYGERfn4bOSCeS8U50rNmE3e8CGQ6v4vEc7SsJH11SUY2yujEor69Hee2YHaVVtZ96i4ObZdXdD0JN2+aybRp+bltubucdwKmZo3Bnh+zYyLDvhhDDJilkyHm5wCckx7C1jGSVFtmN6gVXH7b/G3YYJ3mVZG4Dl09MG+Ls5FnATE5rseZTLENHIFgLS09XCOqGKzBqdYEHybcghCOzXf9P54Q8D9tXPunZdDK1iAguuQLlSPS1Ix09cJo3NO5129RCw4BgvpxRi9t6IM8XyHnW06EIK5ILqaBK0lc1G6n2L+FwFXLx1k6QJs1Ha5G82k1wmYBbzubCoc9SQCOUWowxnUhSFnkbN0sPaMlkbSzaP6mvY985PS17l3Y270VHaxsy0TbwdA+4bSLgAxpGeTBthgdECHiLRqFyVAVKKkqhKAQDPTGkRRkCNeNRWuZDT2s7du6LgnvrMPXkUagqD5pcWHJ3ewc+e7sJoXGLcO5Pp252KemKnm1rq1vaDYyef3xs4YQxKyHL6dYd+855+7k3S9Z/8Cli/Zbjo0g4dm35EvvWfwRmWJMMAHJxGKFwCF6flx7asxMTSrKYNcHAng+ex54DJtK68wL2DgAHooCnqhKWnYArk4a3ejSeevbO9U0b1i94+PeP49ilYaBkKmy7CWU+IKYTNHU7jNi+QaC0RMLra3UcMZ5ilODoMcdgzdvv48c/uQDPP/Q06kPA1JPPxduvvIMHVx1E2A9MqQXGVgCZrQdQ5j+AcJmCM5cU4VCDC9v2fYl/3NmC0qr6YpfMkdVSsJL9KtFTE3S4kBEyJMWCnjKxd7eOfXsHsHNXLxYefyTmLluqVdRNerYOtjJDS9a2Hji0dPvunRjd4MHoGXPTo2cv0FpbE6Gt27ZgdI2KKcefDsOSEY2l0NV2CDQbRWVDGWoqK8FoBna63wl6pW5oyQHEI22IR6OID2gYiG5H/84vsH0jIKBOk1X/NKW4BqXVDSitG4eS2nF7g5WjVvvLaj91BQItVMmJ4TiXbMtWhW2r3HFoojnikcMZycvfC7UMebGaAKjkiiW7t1+lJSMoqjniEeQ741xKtLPkcAx+nYLCZWEbfsLUwTxrkeQMivLbu3TfrgbbBvxl9UjHe2XqLgeTXQOOOxTh37Fw/L+1DCOcznMdhLd07JuCuh/R0/2qP1SHgc52JHt2LQ9PPFl3EoIKLNPBZaZ4ewYPbvqF7A42ecsnP2WbTh7dsFgj9w3iptc/atHG6I7n5hnJzoWyt3wLt/XAMH87b3ft7HMZoxZhjhmmA2raKrf1gJGK1w/0dBw92Nu+JNZ56PiBzgPqYE8LtIEuZONd4FYcgSIVZUEXGuotFM/2o6R6PkKjxkEJBJCN60hrBGqwBp6i4k7q9nWBqfGWrV8u80yaunX0mInP6317zv/ikzUzM7wMc04954nSMICBrgWaLmnaYLK2b99geM6JZ+2vmjTxeZ6ITUh090/yjDlux4IV0x4DPJHOfU1nfvrSo1e9/cx/0JsCGubMxAnfm43R48aiqMgfkaCFKCG2oO7+pqbWipUvv4r+bbsxpRqYUAq0RIB/f5hE1naSkGIpIDyqArMWTsNPzjot0tPZHn7ijj8h1DgWjz1x7eDHLz624IG7P8PyFZPw0ztvX/X7X9x+Asum4C2m6E9yKP5iaIk4WiIWykoktA7qeGEdwYop3Zhw3PnoaBuPDc89hlHVfmxa34mKsVvwr5fveX/buy8tX/V5K77Y1IL2rVHUlBK0pSkMIcCMKEaVAXUVFEG7D6y9D4cGgc6MhPnHnYTJ849Jq4rpBQy4vIEoY5I20Ndd27z/AL7esh0P3v82xjz1tvuoExZdPvvUH7VUTVp8Y90Ri2+sm9JxdPzg2jsMg+k00Phy3XR/R/XEI4P7Pl95Y0+3hvJJcx6pKk1VVzVOlTKGJzLYE53S3N0x2+MtRmntkauFkajjWrTBXVW3tmKGt6eif9dZRnQ/JEUBZTJ4Kg4tEUHWIkgMaIi1f4nEzg+xbyOdIEw6QfaErnaF6uANj0ZReT2KaxpXestGrXYVh7dJnuB+KrmjyJHqBDe9gtsqeE7EJAgnOXMWBxewVUqlbKJ9481E8sATnvw0t7IlQ1wFItjwyhEgkpI0Bg6epMdaTvCPPe4q7uQ3WKJAmcwtrTTVuwuCAN7S0Uj0tcBbNnEIByRDqVLfGtgy9HvpcMUT+RbAQXBbkRRvj1o8Dom+NgTL69Em1iLZvQMQlnuYW4Ah0gAAcEjZeOfOS33V0x+FwWVnpip0aaOmbWbCvqo5fxGCv5zq2nRj6YQzT+amFiJU0gSoBZb7xnBb5aYe0JPJWiPZNy0d65mbinYuTEXaqrWBdmjxPlhGEopiw+8Bqr0KJh1RhkDRDLiKlkANj0lCdkeRSdTBVXwAnvIt3BI0E+ud3dXc3GBkCErGzdxki2RtrF8vTsWj1U1rV8IdGgPXoHvmtnffntmzdyeK66ZhxgnHbKQml1IxSfOFFt7qpsxQXd3zSi4+Zjckp4uhobFvFoUW3qoleuZu+mjNH3d9/kHtpndeQ88AsPj7P8KJ553z/LiGkr3w+tsBwWD3zgIx/KBV6w9u33/W7s/fqRjN2hH3AU0xABiP6iNmw7t9A+K7WzBuSj0uP+cHOHpeqTZ2QsWmPQcEfeyWX4frx9Ti/J/+EPfd80Lxpi924bpbTsK0Y763+4XHXzohtX8HTMIwOmijLa7ge98/Gf989Hkc6LawKCSjrETF2v06wh6CI91/RdXMSzHj4jMw0D+AvQeTePfVtWhq6Vj++/tu6jzqXE+kv5sZ/35y1bw1rzyPCtVG9Zw5GLfgNGx49218uX876sY1wp08BN0aQF2xhbL0FlQrE73jF59wjydcuttpe6UskAkDXEKGS80HIzO/WPX+ue+++jQ+eO2K+qOPn/lq/RHHo2z0xB2lVVOeJB45LRWV7YBS1Cp5tNDkU657Xe/aealpCKZUHHEPtK4FMgx/oCzYxHRb7di6akpk51dLi0dNQzqTAUm/t8hf2YjwlIX3qlUnN9npwQYOWyXMHVWNbFBNNZ1ZqlCz3le2A3rPXMTb6rgJGOkM0n2HkOjfDa1rN/oOvXVSj01PYpIbqq8EcrAGruAoTQ3WfaQUV26UfWU7JE+ghUiuGKik5Q6SXBgqO3BoTdhfOQ2Kt3yznY1NcKID8pBbPrmMS4yp8XTf3nMJHHUpH3E4BaVMTuvJyMx0pAmyS4YrUJbu3rvWG5px+kffaYryHS5qhHNO/y9gUXBboUzKfr3qd0LvXo0xM47Fupd+D394HOZd8fESJrkG8klO+XBWKilJLd49r2vLC8+MPfYXY2w9E3aYW0NaBZrfPFDF37H98UXdRbXz0XDyw8TMxusJZbqw9YDIxuuNRNeReiI6RUsMNphaqgq25aYS4UwBXB457S4q2at6vD2SSi24vd2g7n5wQR37LV+nEILZiaYzbK4kqSu4n/JkrTnQtUDnRa3EU77FVVy6W2J6gNu2StSq9d2bVz63f+2bU8qnLElXz1xxMaOml5r9k4xUdEqqt3VZf8+gnErHkRxIQsgeBAIuFNfPXqu6qZUajE2IDaQqIm2H0NbchIP79+JQUzvSSWDB6Stw2S9/c+f4SWNWAqZXpLrnxbral/T3xutNwfS4ZqvbVr/fsPqVV9HbD1RObsSC5SdhyfJjXhw9unLjw3+44/73X30TZ155OS69/rof+IJ6wGjdeekbb22c/Y+/PAW/lULNuErUT52NbWs24o5/3r8x0rpj3jNPrALp2om2DAU3BRZPEFgXqcAtd90SPf/cn4XGlwlcsIRga3wO9rSl0L7ja5y/REJjlYV06WKce+t9P9uz6bM/XX7Oz9Xa2jIU+7yYd/QCnHzuaZ+GJs27e+eGL27/9eU3zmPxblz503Ow8NRTNrV8tXpu96FO1Cz8wdauQaNo/ScfNbR++TEyrVE0TnFh4ryjMHbGPPiKgyYxE3JJWVVryegpT7JgeBso0wcjsQlvPPvq/R/96z6omgF/pYTSilFggqCotBh+nxfe0nIUFRejYlQjV7OHaCYeAy0aC5dLhccf7PGUFLUWV9V+Sr3lm4nWNx2KJ2LLpbsTbS0rBnZ/cIPfayMw7fRbYaWqmMQM6g7uF9xy82T7EhiZMPGPWg1Z0gg3vVTxd0BWB4fSl3m6Avpgg60LamWNIiOTqjIzg3XcsMEFA5FcSaZ6IrKn+IDkLdsheUO7iLt0NyRPJOfnaK1/YHJ35awLMfbY3xMrE5lB6DAIPyzhtlXmKmptX/PnWLDh2Ft9FVOfsM1MeHi7ZytM9XfEDq29Y9tTJ1/uKa3CjFN+3bpz1UN1k8955Uxv2bjXOc8JDr/r8i+gG0gAQKmjHPtvufEAUFo//6nd2569UPWV97iLiisysUPIRJtPCdTOfsAyUtUE1MyPGcI2/K7iqvWC69CTvbMUd8k+zi2Xgx/kARHCObdVKinJQP1SDBx4D5znXIzzJi2uojZV8XWp4SlPBiVJo3Lej9Bx3QG4BFMLCUsPcFCLCwBmrJFY6UpI3h5CCLf6tlwLOxNmpdMfJTxbgkx0ihSa+aAr2PC2o41IVYG6o3ZWC3V89uR2M5XGoqv/tkTx134GKzJDZCIzbEONuwJjVgYnrrikFt4ernfP27Xmw4e3vffczC/Wf4BBHYuiKcCWVATCtRjdMA7h6jok164BcXnx09/finMuOvsECEHNxMA4I7rj8q5dmxcNasVQSsas37Hh3QWfvvAc2rqBkgnj8LNbr40tWzr+P8VV/naYTL/x/Mvu//STbbjvlZdWH3XcaWcK/dDxHz77xkPvvbYK3dE0iqgGpawC59/4p03lrGPuqSctjw2a3p4H7ngIPp7C/ijQ3C/wwyOAHR1AaWUA/qLiZipLoURSh18mCHtTWPHrmzf+6rKL57271UYqK2Geay1eueeXf1165b3XnHXRDx9s3fY5brjv4Sff/vc/L/7dVT9bMmHq5CUnXXzJxn++8/xffn7hz2549v6X0bz1i7ln3HBbc2WjnG7f9snM2ZPqcfxvf/hi3+A5/lUr15703lPPoP/FD+HRejH/8vseDZaX7s5EOo42BvumyXYmDLmotdgfbLro59fPPObUFef/4w/33BjZuArfu+xMVB1x7vW9B/eeO9C2bV62bS3ipoHerjRFph+Ztq9Q0dCKKUvPTlfMWnGxHKj9FNCLuWUrnPo7kDl0PKFaKDh+1t+CY+ffmdz1xht2pPkUdfxxVwGWG7YegLBVWlq6G9xW0b/9SthqnBSNf5Xr/ZOg9U0TcnEz1Kr1kH2dkE0v8aSqVUZsVfZ1gbliQ2YvQlDOmc4tLgtLDzgbCkkTEIxJnkiie/tVeqIHJWOWPABbKx1hITBkBSgYoUy3svF6PT0Ad0n9Km7pgaGIhLxYjimJdPfOS82sCW9oHEwtXSGIG+6S0R8UXvYjOgORczU7jG5AOOf0W1kK36gJhGeTvbM+++uRm48889r0/i+e8/bs2YRpZz+Qrl3w40ozHZ1CiaQJkgu05LYqeUO7mlffkwpUTnkz1HjcVZaWqHNcZ4ZNVIQQlMrenmTnlzd9/dzp10y79POrPeVTn+BGJuxIe3PZeEKw3CqywEDVsf52JKcO/x+Cy4Kqg0T2dxAQW2SaT+HwRIi3aj2xEnXCTFVRT/UXIGoS0P3CzJbwzGDD4J4PHxlo2d4QnHz8y6FpJ14gtJYT7OSB0whRkkKtWSMVNbwNZMKd2z58ZMd7/zlp79e7kZVKMH7GQoyeOGlNiSdZq5lcCo6Zf2dlXePLWjoT/sulx+9t7xzEdf948u6J02Y8BGRLAACp7nmWZitSaMq/QeT0po+fX/fkzVct6IqmccKVv8YPr77sOK8/G4Q9ODbZ747+4+abHtu1ZQd+99wbNwbczPj8jX/9de3770MJ1OD0S69ZNdi564RHf3cbfvfsO8/PPPqom9c/e0vr1j0D2P7+C6CEY0OzwKSjliK6bwsmFA0i5h2H05fNwqg5y3f/+EdXTJJtCz87zYVI3MDyX76y8pNVb5z02H3PwKUS1JYInDQbqB5dh3TJYvzpD0/jgZf+uX/O8nMXN338+MHdX21xb/zkc0ybNwvhmhI8/9h/MDiQQChUhJN/cCmOPO38a1h6zw/8xf52KgEoCjb1R4CnH/jXb7588UksOaoMJ/7m0bdrp55xqiPPa18MKmWB4H5nlMiEAWo9//C/1q1/9Le47Jc3Yvr5fyKA5YLoOBqJ1mVQQrvgHvtmNtE7u+fAnvN7tn5y6UDzZvgCfjQu+97G8OzvnQC4BhxXZ0E5HP4MgSdi9u26SPR8+hdp1NG/IoEpT4IbfmFlwiDMIIzpInngNBAlCe/YN4WVqoLeNw1WvJ5QZghX1XpIoV2Ca6WEZ0scA1slCeKsB5EjKYkhnwRBOTe9slrU1vLZn0T7ugdw5HU7pjqbCi6TggAXkfNfZIonkuzecXnk6zfuaDj+98W2NjDO2W7kHMm4oJK7qHXnixfHOja/iCknXgPYJmJ9GUw//2nCbctFKDO+S7vwTT90zul/KwJOgIPI7Tqp9fnDS8WYSdNgpAfw9YdPY9SC8zHtrCdKLG1gvNPy5JyVha1K7kBLz653n05271w+7vhfF1vp/kkOcaMgtDW/H6XU2vrI3J3ls67AqKNvJpYer0deDFUYljIi26EgglsY/rwnALjlJjwTJlaijlNPhEi+TsH1YlBJI5KvC0a8nsf2nmsNtKyAkDQ72bJIS2ZQtOj6SYq7dI+tR6cII9ZIKAAp2MRUV6x/6xtvfPbcI7NTJIjGRWfubZhz9K9C1Q1vOx3KwZMgPBEoZTsAJTnQ13zKLWce/Rb1VeDOl1aPKXJzqatp6zXxgYFximz4vaXj/2NwV6yz+esLd6x5bemnL74EVtGI3/7r1YsbJ0z5N6yWFa37Wk7YvmHrNe+99ARt+moPLvnFj+CXbfRFUti7bRsWnHUJTr/ix9MR/fpHv7js0hu4XII7nvui/IPn/ti7+83HYEQ60ZEGPm8CrvnNz1FeWx/74P6flbgVgYUX/BzjXb3oUibi3pt+A04Z5jdSjC03QRp/iIt/ceWdFx5z6m+mzZmPj9ftQrazHd87EhhTRXAgwkDKj8LFd786obiYcPRtuXZw0PBHDu09V5i2uv2TF/HGu1/jjKuvw7Y1H6PjwNeYOmsOjvv+j/aPnXvCRYqL6bKrfAsAfLLqP+8+fP3FJ0yvzWDycT9E3dTFuxVfsEmmgDAyYdsYbAhVVW4MlFVsUitmPrh13Re3P/vz069ZevwinHDTg6dSb/lmLiTNjnccTc3Ohcxf9xFcZTsAb4+pJ0a1fvnek91fvLJUybaiZvZx8I+e9yqTqUWF4/VIPWU7lNIJLxJh+Hn3Oy8IpWwHXOWbobijlDEDclErkcPbRLZ7Hni6Aq6xbwq5+IAQXCZWsoZYkZkg7qiQQ7uGGI3CVoZNfIa9Qod4OIJLTPV3fPnIYtsdqMK0855TrUx0CmjOd2OECyGXZXdoV+eXj7YJbqs1868YbWX6J+a4Cg5DkUqaaaYrvnxk2Zp07ADmn/tHHPrqHQTGnR2tP+onZdw2vZRKmsD/9uObBYEQR9V3GAghuOWmTE5//d7vhBlZi7qpS7Hxld/CGxqLeZd9dGzO3EEpzGikkqRlk/2T9n/0x1ennv6nqcK2XCODVfLWUJZb8pTtOLDyx6lMzy5MvXSd7GwlRhaBb8tnyG8tnIw9WyFcL3YKBeGCeiJOUpPhB3PFoLUtFQO7LxBCHbSJkiS+MSuZNTAe3PSyiqN+LayBcdzUQmCOPwFT3VHAFdv1+v36rs9WYsrpP3tzypLTT3desWSNlYnMFLblYq6yHVRxXGmat63544O/vPymjK3gt/fe9bIZbVs60D8Q0nr2Y9/BLqSVEOKxPrg9KnqbtiLd1QPPxIU4+4qffUTTfdO+Wvtx+OCePVA9Psg+HzZ89AkuuvFXmDvRA0/N4nsS8XRFd8v+s44+78eViH/181ja13X5iUc9Nm3mbFCY6Nq2FoNpoM9UUVlTgQmTJuM3j74a+sGKxdGqgU1w1U7F9Xfd+r7W9MnyB17YA2Gk0NEZRX9bCy47ScV72/147ONPLv7k9TeefPnRR3D30y/eedcvb/3Nlx9+guoKCTPGCIyrtOGvmICqhddEa6Yu+ENJdcUmJHrmcgA2qHn92Wc9VFpei9v+9dLM5gMHTvvg6cdv27ryGRS7KMbPWwzZU4ySihAmzD1m9e4DHUet/Nvt8nh/HKOOPg0TF522W5bcURBbtbLpCnVgW135mCkRSK5YoLr+vfaoVvrodRdc0FjjxZE/unGwdu5p31Pyu3a7c6EQ3h5uC0rBJaJ6IoC7v2fryuciH/zx/Mp5Z6UDk1dcjEzH0YQBQvJEqG16idE/CUZ0iihqeJuWTHucSO4oN1NVguvFlLpiYEoSVrwetuGH5O3h1NvjmOAyHXa8ngAQNGeRh8Ig2dxZ4PlnlkuUuQa0ZOfCz++Z8P60cx7fXDXj3MVWJtYIxoyRHYIDQkquotY9b/98sHL6eXcGamY8ZBuZ8FCgC+eS5PK39x/64vZN/zzhancgjDln3NKzY9U/Kiaf/cJlRVVTnxgiDf4vxYAQzn73u9+Rb3YTghJCxOGrSEKoTUC97V89s3D09GXtfYc2B7SBLoTGHQtPqOEdYevB3I3vfPm26VP94W2R/atv9BRXR9yBqg3CEXCIApMWB02gkk5lT3nPVw9OL2n83j7FV75F2IafUGoXfMI5E2sicjzvvE20cGS2tgoqZUFdA4KoCcePkZlgnohIHjhDZKPTSGDKk6zsiHtp8fi3oLcuI0ZiNCk/8nZhxscIbrkJVZJUKdlPJW9PJtJywkf3/nCHltFx/K+eHFs1bvqj3ExV20aqmjKtjKoVm5havjWb7pvetP69f6365x/+/fYDNy+yTA3X/uI8eBXF529YeFvdtJlPVE6cvWbO2ddeMG/5ub86+pTvPd7T03tD61efQ7MtTB5fibaDHWOEMeAt8ss47rI7fn3Kpb+4aNO7L/98wsw5uPSWX50QHD3jKdXj6978+t/vOfrCmycxyRMZ1Iva33720Q+Tuz4Gix9CoqMNzX1AtmQcfvfXv32qaj2jr/ztPRdv2bj+d28//rexo0sE6heejoWnHv9ApCdx7D//8qh0xS9v1Abb98rN+3tw7GwVW7bF0dM7cPr5N/yp5D9PPHiTS+88+vr7Hjj9UHv3uV27d6EnRvDVQRf6m3uQOPCuJ7b3/ROSscSlas38J11+X7fk9XXXN04uW/nIveNLlOxVDWNGNx31/RvmHHHqxZ9u+mzNRTbXcdyPrn8mMzgw/cDmz+u1Q2uZaero7kjCJ/qQ5q6yyYtPurdu1vFXlo+b/UDp1Pkvq8HqdWrNnPtsbviDIdfArBO+v/6zN19f0vbFy67BQ/sujG7/+DYr3X8uh5pgMtNlb1EbkYra8kxWf9XE54MzTnk9tevta1WvEnSNPfk86vZ1M3/lJhpofI0EJ74Ib/lmOxuZIdJty4gQlCjBA0Iq3QuqpADCBfX2QAocAgGhwvI4YwCXQVwDhMiZ4ecx/2yOAPYd+yBuq5LiiXRve35d3/6PvJNP+dOFlDqeCDmwvXDIZ5QpKT3VPS96YPW5NbN+eIWwTV/+zoYAEeAyU/ydPduef7P369WoGDcH/pIaX19HM8Ysuen7OV6DEAKUjExu+65keCJ9V6UYWhc4/xgXhFpCgBbXzn6AQ7rRyAzUBisnIt61GgOH1l9YOvbYnwouKKEjMxEJlTR/xaRY/6GNNwdq5/5Z6OkKyph+WAout810hb/6iD9Rd9kFfbtffW70kt8SG3m24ggn3uHch3yqTd7KOzc+iJxhqSA5g9DBrdcQpWQvQkf9GiC2MAfGkcTuCyjzRER44a3CTNYCXCKSJ0KYr8fsP3BK+sDaO/a8ce+U4PgVmH/xXwg3+ida2egUSgDJ7W9PtDWdueuzxzZ0tx3Agc2fAJ5aTJq7AIqs4tK7Hto8YdHyyzgraqVGZKZlAUp4xsOWEa9f99Yjne++8op794Z18PoVXHDJ2Zix9MLHq6YdeRtI9zyQca9rg50L/3P3xe2d2z/HbW9svJpzd1TwdGWi7bM/LbnwuusNzvRPn/9ras1L97m3fdUOQyVwyRJszcT0ZSfj9oeeHt+6491nasaMgw5q/fbyC5eX+QCXAoybOqtdSKM/ONCWUivLyzB+8qy/9U3bcNOuPW1oaRvA9OkVWPnq65i9cPHO839yQ3rXu094U01r/viHv99z0h0UKw+sfBVHLJuPoroj8doj98C9pxW1H/4Zc97958tjl1+GScf86LKJR5x58qJjlgnJXYFsylaSq/8+UH3E6af/4T8f19774zPaD2795IITr76XAKZX62s6I9vfuuzV5964cNt/HkMV3YCNH658cOy4sQ+eef1tj1dMOf4KeEv3ca17Li0atdqy9UBxTXHzj+5f2fz+71Y8M/f7P30iHtVCndtXnbb/w4fvKCmvgctbhKLSACpmnfqQFKj9lHsCLYqvZF/lGfexwZU/tanQtigTzjlWaL2zQRKjIBe1QSpqlcLz7ha25RbZyEwS334llTwReMe9Lqg7SrjhdzIcXAMCOQp9LnTIcWQeqUEYPnT5cKJc2jNAu7a8HA6OPgpqoGaNlemfRIZ8Lwu7A0Gp7O0e7PzwYVdgFJgaaLEyfdMcYZbjV0pBLWFnS2IH10IACI6aioHuvfCGp4EyKctty0UIs741zPk78AR6OHXxW2Lhh3LgBLclWfV1ecqmoLdlJ0J1MyEARJs+hW2kK0jevjwvKybUFGYmXDp63t2J7l2qsLPBYTuxHPGI5LcSlltyFR8oHX8yojtfArdNL6F5DOHbjR3Et+AKhXgDAUC01uOIp+4j+BreBjf8JNtxNDLNpwjf+FdFYOoTsNKVhCkJqoZ3iHTv7MzGe+30zv+8Yenx+objLsD8i/9C7Gx0ihAAsVNVVFWSe9++P/bFk3fd4a+e/H7D2Hosv+A63PTseqLFOjDntMswefEFcyzujgo9Xi+UQIvkGbV6+3tPbX/8p6cdbP16t3tUXRUUCbj8d3ebJ/78scqqGcdfAWRL0v2Eb339r6nNb/9zLbV0nHzJNQiNmvGwbVGLqVXr1PCsv21cu+E3f/zBzPbHbrreva+pDwvPvwx1sxZjMGZi1gnfwx///RZjqjva/Nm78yYdufzJX553xjPjZy8AlxWYoKgc0/gygSfy0WsvI1xbB+iJuqmN1aidtgh7Dgr4PSpu+uvTq5/6813VB7/40FtWMx6e0csvy0YOLb/hT/ctUcdORNeXa3HCWafd+I+XX3lz3vRGhI46F+t2DOLzR/6MF3+x9J8bnr1FjJtzBDZ//CrKZ51wUXjWKd9Ptm+8mdmxCb946PXafRvXYs0TtwhA0txlk54Njpt/56W33LLE3TAZ9Q01uPW1bUeGpy3Di7dedfkXf7tMQI+NY57KjVSSNEktbraNbElF3aRnJ515a/NXz91+acPi009fdO0jbPltbyyafe5P/zbm1JsuIEoJ4ttfu1pkIjPtjs/v5r0bb4aVrAmc/KBsD3TPFH27LibeutWCKknB9QAI4cKy3EQAxDf2DZTMvxNyURtSu39Ism1LkfNOJMJWSN4+f8gzsTAtLB8lX5BHkj/gkrtfix1ckWxbh9o55+0YNhXOM3MLIgodLZARa1m3PFA96zUnHCcvZnKMi6nkimVibUsTnVshexQEysakB9q+RmjssWsKjF35/zArDL3P0EqCkJFZ9t9aSXIASfmEFfsjLdsQKB/Xrvo9iHdtQbqv6QwquwYc8sVQKCW3DC1UVN74MgWQjuw7JxdXRfPUy+GaQLiwMuHQ5LP+kontR6Lzq58zyR1FTmRSeOC/GUc10pB1iHJtxeuFq2odlOB+WJkwseP1IIDwTX1CSIEWmOkKyL5OYaYr9X0vfmI2r3xOqllwZ9Giyya51aw3dORVY4WVDRImpyFslXnr32v68IXPe1sOYfmtb8nj67095TV1+2ec8QvS07Tx5vadG3Di1b+dxG09QKkap7K/I96y99y3/nCOOLBtw7Qzbnrogh/+7hE5smstTrjwaiw9++eKpRt+YRv+3m1r72j64Lk3QnUTXpx/1s/GZgZimHPKJRc6VvjhbQe2bLjl4V9c/tADP70mtHlHK1Zcfxv++spzK8/8wfkPxHZuxqipk/Gr+/5VZyY7F3avfay1qq4Kj9xy7cUnnv59nHL+ZWtifVlYTEFRSXjboV1r75CEhbKyMgx0bDl37KLjnxjVMAGWDSR7WzF58piVv3rkubu3rF2LyOYPoOtMV8vn3e32KMlzf/H7j/Z0mXjzbzfe27jw9NPPvfxi/Pi8+elfvrTjssGKWdiyLYoX/nwnPn7yThzauRUbX/qjUIpHf1A08cQfWWa6QpYIv/CPT5315etPYufzt9rJth2XcxZsoWrJvstuu/epdR99BCu689KzfnY7uejxDTPbImk8efH0vU3v/Fl0b3zztXjT+t/Cdsg9c0+9bKwpZLS8d5cAbMVmRa0IzfmLNyCnR51yG/HN+MHtRmT3D6X6Ey+Au3KjSOy+AAMbbnLNPOtU3rf5OtHx0d+hBFogFzcLAThu1cwQVroS3HIL15iV8M94GMLwEzM6hQjnth95MRUmnQ+Dh8MXbD6GzVYZk9M9O19ZqXiLEJ6w/FJu5PwMCjvq3K+ZpCT1ZOfC9EAHimvn/pkbmXBe4ZgTR0lEcg0MtG34jRaPIlAxHkyStEwyidKxi39ZmOD+bZDAd9UG+m1/Kb7TYtEBMyomrrgkk0mDW1ooWNWIbDKN2KG1d1DJFRuKSsuHn8IxXi2qnqJHm9f8kSjenrwnvRjRsjDdNtKV/qo593nKp6J3y5O3D9EzyTCQWJg2XZDblouzyldowiEsl2D+dhBPxMlUsNyCuqNCqdwIYavghh9yoFUM7D3XPPD2S7RozEp1+pW1SvWiW41dT22XK2c9Ql3FLSK3TmKu8LbE3nefNls/q1587aPE6tt4YzKy/6zyeeccCwA733z4rlkrzoPHV7qHGwPjSLZ9id6+9o4vH/nZXY3HnLvye7/6m69izKRnP/znraaZ1XH+jfdUc54JM5IJZ/Y++2Wmc+tpU87+eW3trOWX7fjw3zurJ81GqG7y0+mB1mUv33W5+NuVS6/bsu4rFNWPxZ/f/OqqS3967jmVk4+455V//v26wWgS19/5wEMelxbS2995oWb+95e8+9YaTJ67FGf+9HYSadpytJdS+FULElPjHzz/5DUrzr96MBCuxIH97aAVyy/zUBNuBWjuAXaufv4vYyYf9etzf34TbH8dXvnV8k1af+dCkNLdC46ef0f9EZOx/bPPsHblk1+PXXETIRI1G0Km9w/Pf1pbu+hY2ETB5NNvQmDMNLxw18148oqpomPjW6/I/qr1QljuksoxK5f+6Cfwltc1Zzp2Xdy/7pFDVjIyY8LsEy6addxp+Pzfv71U8GywuKSo9bw7XiDVyy7BO//8I7jFpXTb3nP71j6xP7npiX188NDxC6+8/5qW95+Ameg6ksn+DgFmcFayl2daVnhGL/wd9ZbsM/Y8t4EUjX2bBmf9Da7qtbCSNbTuqF8LYfjR9NR2Edt5KXJux7nMR1sIQcH1gICgwj32Tc6KWiGGDUxGXkb5W364KJBCcZNwRmfOTW/7pidROvFkyJ7yLdw2vbkx4rADa6tE8fb0t3xxu7u4DoqvciPneauBfNiwc7BjBz6cIACUN8zFYE9ziPnq4Sqq3DisX/gOSKCQj1AwKdD/cRvh5DQQwjm3FXeg+gt36SREW3e4KxpmQwDo2/eBLCzDny8aTkiL0woJM11RMuboXw22b5eFpZU6e9c8IyuX35ALLqGSkqyc+aN0dPd/YKQjM6ikxh3PxuFJhhQk2xBS0CGMiL9yLMMJ8sGtTBdQko7/HyCoGhfRdbci0zNXmXjBbKl8xsMgTLf7d/2Iyv4OVrP4l1zvb4Tk7YHkiWhNr7+V3fTnCxrP/fMiYcYaud4/MTjnsrEEtqoNti4baN6Kud+7br4wIjOQPbQckifS9uWHl8+98u83Ni4682SIbLC/e/cPP/jXfVh64U1wu31dXE+M4lYmzCm1apdefrQkuwZgZ8I9Wz5wV46u42/85RLx21Mmf/j2yy9h5qk/RllNNe749zvnTJoy6Vmw8LbdW9qX7Hj/LRx10lGYuWDhrWZs3zm+SZc2vvn4PzZ7i0pw4W2PEG5nwm0HdmEgzSGZFlq3r/5roqcVC089/8jq2nL0d/flrLf6IEnAvn6CLZ+86SDiVhbn3Hzvk+Epx+Gfly98tWnd62+7PLWfzT/2VPhU4J17r5+0f92qf1cs/GlQ6/v6R6rom3bLoy9P8NZNQqJlM3793GdjTzjvTERJNe668LyjP779nAPpjj3nA1J2zLyTr7AGuxvKjzz/SN+o8f+x+nZcLrLRKSdfc/8JuzZsQnTXh48IMMNKtS5bfunvyeSTr8D+rRtmVx17VU34mGuL5NLqL6yODx4rKdaLa2ctQtNfT/zY6t//PSZ7e8BcA0IqbrazfdOUxjNPooG6j3hs649twSXBAi3wTnlSUDVOKhf8gYw682QMbPsxGdx6DbGzJZTnlLsid2EJwHEyUpKCqPEhDQ6+Bc8S3961CsElJrujA4fW/S7Vuw/Vsy58ALYeAMnb9eef2Vz3IRx/huiBz5aUjzvmGceqngy5JTviKDWejbctjbd9DtUjI1Q3Pd1zYCtCjcu1vH5hxNn9L+PCsH0h+d8LwhAwkSMGVU0+tbN7/5corZnAPQEXBto3ItXXdCaT3VGAy6LgP7QNLeQPT3xeUBnxzu1XMcUTyY8WQzwE4SQt23qyJjTxtDMJAfp2vvIhyyUWjxgTiDgM+8iRNL7lxRI5iqejQ899HJU0ktz9QyJ5Iqx2xWUQtiqsTFjokZmI77hCHn/eImJpISL5O4jWPY+3vP2SSLUt9c++cAf1Va/nWvc8OTznPli2QqTi5p0v/+HDsQtPgq+0cqNt2aoUPOKe5IHVfw2Eq/TgmLl/BoCBnvYlT9509jNMkjH7hPOXCKEHqOSJgJXtkEvHvSZ5y3ZA6IFX7risd92Ha7B78za6buXryEph3PfBvvlioB2nXnJjurah8RXA9HY07T/rhTsvuT0o21hy+o+aCQiXQ3PuO7R9zR8PvP84zrrm5nuEEDQ+EGts3rwBk4+Zj0Hbjy/+eVt91egGyO7SPeMaant4ogd6OtY42HMAGR1Yce5F2Pf1QXRte+MNW0/DUxRsWvajny056pyLsfmlPy878OHD3XOWfe96jwQc/4Mf4+Mn775w81uPHfJNPm+RbWXCMvTin9z31BU7Pv8IXds+uX/pRTfd9JOfXrTmB39/6+VVb3+I53+24vadL9wkiuumPa4KE+m2Db9x1yz9mVq//DJuJEaFayo3zj7nJqy85/JziJ0JS96SvVamd9bxl91FSKIN7Z/98wCVlKRSv/hGqfGMU4V3/Kujl19/tT88Cv1r7n914LM7hB1vX8KUYBN1le0Ct1WpZtnVhCdrYSVrHUFdtoSo5ZthJmuF4m8nDT+aJSR1UMA5+ASOjT4ZwYHJhQ8VjAIjn8mRmgAh8vGG+TGXWh0bH7mxuGYGgnULbrfNVHUeNxjS8DnBxaCyO5qJNZ+iJ6MoqZ9/p20kawmlFkguLlHYClU8kYFDX9yuxToRqBwLyV3Umh7oQsWUk89DgR/qt20UyHdsGUguW/lbZ4wRo4TIt/+AYzdFeNXUk36QSCQAQc3SUZOhJwbR37z6fqK4o0M6BTJ8UAljerB+fnPP3o9uJpK7HwUR8nlvQyd5Ri9Wi2rWhKZ8D51fPhTith4AZcaQ+9rhrEpSiBsUkJbIYduOoegrphMzMpOoJftQPO0xbiRqIGyVUKbzge1X0vC8u8FcMRA5LeJbruXxHZezUcdfIYcnPyVVH3mbsNNhooa3gbqjTC1q69v45NdWz25MP+dXdbYZrydKoMU2B8ZJZue88sVXVQth+PeuvM/Y9Nxtz4wfPwUzjlyE4nD1Fw7fQY3D1kKu8MLf9ez+8qYHL13SGUvauOKpTT+YseyU1W5fCe58dd1cqvVNy/R34JjzrqwV0Eq7dn76521vP37XrMWnQvUQ1E2eey/gGjB1W+nc8NY15/7itvaioK+LEMJ3fvbWq2ZsANff9fcblNqZ6GzqQsOMo/ZDGP5R48e/On7uMdi5+oW1A72HILtkXHnDb06dfvSpePn315zkNbsQCNesIaprYMLceau+d+ujVxt9hyqMXW/erwTcKAn6cOFf3hy/bdUzdR/e92ONehvetoWSGDVm2uOLL74RXzx56ylyxRF/IiqXFx53/BWXPvjeEyQ0EX3dPVj1u+NE6ezlt2d3v3uH1bfzUnAu06Ix73E9NmH55b+ptV2VWHXrKQf1eP8kyVO+RQB0zuUPHtfzyQMN1sFX34ORqiYs0CKIGpfDMx4ONC5EcM75d7PAmPXJ9Q++kPn854J3rHwG6fYlIMwi/saXSbbjKFBJczYDtipYoIXYmTC44UfRlCehxxoFoZYgSrIQnBZDGEE+XHX4bOTi0VAYZyhEwfMoBGWSuz890LKie+d/UHfkj1sJk9NDnJ3CjiJnCUBlf0fv3g8e81dMBlODTY7RT44OMORaLmh03/tTbBsIjTkSqd7mSa6iOvjLxr55eOQB/tuWoaB7yKVUiG+dMYZTZXPGJkMfnB8baj/zVUxFpHWnWjF2PkCByN63wR3ihFnwP1LCmM6zydqKxqXXJnr3wUxHZjgS5sJvYr5CUpObmXDF7Et/rfXvxcCBj/8uyZ4IuK0MGauQwzXaBf/GYYVguG3LOTgJo0hQdxRKxSbYWsjZ+Lpi0AcboNZ+ytWqdcLOlkBrPkVATqNixcVc2CpR/R3MV/spbD1A1LJdlKnx9K5nvxxc949Jk8++9Umm+DsgbIUI0wtbL1ZHn3hxfMe7z6y/a3ki2n5AXvrTf5cXSTZmHHWcNpTxaJte5infvG/VA5mPHvz5zcddetuLV/75BbmmNrj/3fuuXXr6Dfe/GgxVfLXp3ecfazzyRDBJjRv9uy5ONq+54KTrHioaiHRACIKi4pK9AJDc/96TExYse7l88uwHVL87apha6cdP3hOeteJEjJsw577pR62AZlIElWwJhB5wldZ+Onnewhd3rn4mhGQfgmXlKCkf/f7Zl1/11N6mPvQ1bYbLH2wiRFC5dNRqohQ3Tzr/LtXjcwNZE/0d++Ap8vZc8o9V1Va8E5v/cVXUNhyQbNFZPz5h79592PPZyx+7x51/pBHvWjBx3vLLxsyYi/Kpx+wKTz9Je+/+q28tWnDpcbC1Uqvr0z+L9KFlgpXsZbK3Z9nP7nugfc8utP7nxvdjXz6xj2cH631ldR9Vzj4B6e6m5TTVfApPtS4jhOlCGH61Yf6DZvPKm/0zzl8UPPFvsjL2jLuR2nG+iO87m7e+8RrP9M6GUraDCKNoyHxH5EZLbisAM4S79jNiDTY4l6Fz8X0TQBxOJXfAc4dOTwrSyUYUE26rlMnptnWPrCKSD+WTzzjV1hN1KKQT5z9WOBJ/YWul/S3rSyqnnHSDsNIVw7Jo5zmmkiuWGWg5IdbyOZjbhVDdjFikaT3Ck06N5QlLhx/278QIC4oFIYTT/2UlIQ7/4Fz3UD3j3M0de9cjWNk4qPp96G/9EvHObVc70WFcJmL49rZtPeAK1HzuCdahd98n9zM10FK4kcivaUCoZRup6qLKmQ+GGk9A17o/XSBAkP8GOpLQXDRWTjmZfyvYljrmmeTwosBlAqaDentEfi6jzHAyFrUQ9de/R2CrxIpNoGrZdlo84yGYqWph9M6mReNfBbgM2dtjda25K/XJLxMQQOUx1+zyjz7iHsENP4GgkD0Rq+2T+7WmT+7ng/tOmHjGDS8uuuohYqT7pum9X6Nh0VnLBddC4NkSygYbmt/5tdm2+SP32X/5tLJx4cnnCc6lT5/646bKCQswc/GpZ9tmvD5zYC3Gzpz3KmArwhZ0/Em/GptKDoz7esNHKKmoBBV6MaAHvCWhXcHx8+7msiciFY19c+PKJ/bv39eGU6/5/Q1CCFozunFlVnA0f/BQyMrqxURyR4Ojwlsz6Qyq/TZky0Y6Hp1SWVe58ezf/iX53ur96N3x1itUCe0i7vIt1FWyV9haaMyxV07IcIJdX30Jnu2fRIjhX/aT22+oW3Dip12rHz1gJfqmVVTVvxdqOAKr/vLTpdGmDb9RAvXvcTsbnHXmjy/Y+8ETU2afeZ2netYp2PDgVR9KFUf8iVXMv1PEd1xOeKraNuL1tZPn3T32iHkIHnHJU7Lq7Umv+/MBs+mVDwPjF71mmQIonX8nIKjIti7jZrJGqpl/J1VdsGN7zoUQlFUedQsdfdF8Gpr0rKg48jahxxoR33cOrFRVnhJPHKdse6hAE0mDVNTqRNd/ezEoHE1FwYZBFOQuDomJBJeopA4amf6Jresexaj5V0L2lO4WtuEfZiU6bt/OOGKrTPH2DLRvulFSvAhUTXvcNtIVjgtTHqDkEpU9kb697/0r1d+J4sqJkFRPZDDajfIpORbtUAEBx/+HH0IISvH/8MMZGwStmnLyeVrWADcyxWWjZyGb1NH79VvXEckJRh1ZiaglrGywcuopd/Y2rZnr2KMP2d8fNgVQU3DTW3Pkzx5JtH6GxKHP72CSOyq4rZDheCvHkTaf6ET++xqyYLFiCcGdmHGRS+nlekCoFZtEDkASzNfJpWCTE6tmuQnzdhMl2CyMZI319d8H0fPpTZ4jfnG0Z/zyy2QX04m7pEnYekAoJc1G02vvWPHIDPeMSyYGj76hODhx6c8AQQ+89YcPK0bXQgnUfC4sPcAkILpn041t27bimF+96ValdIVtpqpsbnqbN3yIBWdf/YjglivbuuE3DY3jEQiGdgFSlvnHvEvk4uaP/n3P5jnHnoExk2YgHe04ChBUDk18DpK3R/bVrEnFo1NW3vfbksVnX4Sxk2Y+SAjhVItOOfYH52Hv3oOIbHv3aepS41yu+MonAWXVFTjihDPRve29J6EWtS4964LZRQ3T8Pxvrz7aTnbPo+7qtc7o54lEW3dfUFpeifhAFL37t/1YoKgVclFreMrRv6qaf9p55qF3XgBM79jJkzBv+Rno3fzaHX2bX/mQMjUerBr3ekn5aHRvffM/Cy66gxBJwv6nLhIErgESOuIeoUdmQHCJMk9k7IJTe/o3v3Khf/q5iz1H/my6rXoiLvTMldLbwbOxRlo0/nVBlCSxE3VEyGm58ZwLRPsHj4EyixvxOiEFWgQc23NSfvSvRWDKk0juOwdWvB5UTg/lhBTkkjpcPEeTM/IZKnyWDtMnFAzhheO24LbKJNdA+5f/2g1hYPTCK5cLM1WVi2pjuSwxe/jh5xKoGu/5+t2bKiauWDlMfy4wHyLU4ma6MrL7NTcBUD1xMfrbd05QSibCXVzz+dAZwf/bD/o/lg76DQmEbSuKO9gUajgWXfvXY9TExZBVILL3HRiJyEzKlOTINovptp6uLBk1629MkpDo3PZjpni7h4xV8pwEkusSsom6olGLbvHXLUT7mjtvdkI2h2adHPurYHdb8DnmVz3fzdXMrW/yZq7MExFDEXKSBuLExw8ZxSoVX4l0y/F298cPssrFN0qzflnC/DWf231f/ZyVz3xQCNMNpsbJ4JarJTHYoM69ppRAD3BTD4B4Ij2fPZCRYaB+/nLuYCJqnCPQ0v35C6fM+MEdN0pMKzH1eD2TfV09e9ffGvC5UT9jyS94qvU4tbhiU3n9WKgytQQsl+wuau1r3XJt67o3cOpP7pxUW10OaAPjc9x6Q4CahBW1vfunKzZ0tg9ixfcvvVMIZgFA+tCXdcsv+tUVRVOWYfeHj84EKdmb0ZQEH2hCcWUj5p1/86L+Xaum2YLLhHl7Fq84HpwGsP7+M9cSngk7ydSEd3y99jezl5yGI8+5Fuufue1CQqQs89V8LkBNpazxZWXUlCcBrbSsZhRc/mJMPvcelmpatSy9+7kNgJweM+PInuTW/5wpbMs14Xu33jh4aAeSGx7q5clEHXWVbwbXQgCXQlOWX8oPfQJtzysfMldolzrqxAvkxitHuSee92Z257/2OqlsgRYwf4ewMmFWMul5Wly/ije/+AmYc+AF9bcLKEmYyWooxc0iOPdeYiXqwB2UP7+vJ6QwtHg4zr0QKDzcTKQQXMx/fOHISpmSMLTBhoOf3ou6BZfBHaj7yLEbpKaAo+IdcRglVywTO3BaZqADZeOOud7OJurym4ictkFiiicy2P7VzxPtX8JXEkBx7fRdHTvXoGr691cD/4tJ2v8/CsK3VZxcW1Q394K72/d9BW9JdXuwvA7p3gPoP7D6r0zxdgthuZ32fsiC3SYgdvmEpe93ff3ubQ64ODLtdojtlYtSq1tyy5Pxlg8Rb/3i90z29oghplhhZXY8GodeqEJ84XD0lwyTooZCY/KsRlIQswVBBbgE6ooRs3cW0vvPkmpPPpcUT35aWLbKjf6Jgphe+Oo+gm34hda2FFTS2NgL5lAzGySSrwuEGX0f3CJ4Kq42nn3PfMnl7SaMcMq4lN7/9ktldRMRrJ/7Z0vPhJlSshewXG1v/v7aCTMXgjA5TSgAYquBsbOfYJLpBbjMTVv5/C8X//WYH16X9BaV7qmqroTbrQ4CzOCcS0xy93/xzxtFOpHA0SuOhj/g7SYEXOtvWREs8iBQM+3xOcu/vynWugOwk7Xpgc5F8YEsyqpHw19a/UVVw2QMbF71b0BJBj0MJ1x9UyepWYp1932vnclKEsJWED+IMRPGx5b84GZfsrsL+1+/TVDZExGEGdxM1MFVsQmQ09XjZrwomzEAhI869dblEsuEIdIV/spxr5WMm522Wlc+F6hteFspnwp1winniFT7EhFvOYFQOS246VU8wSb/xGNhpyMzUpsfbRNa/yQBUHnMaWcS2RUz9z/9FVFLmsD87c56O1VBq+bdjeKxb6Lr3aeJGa93ihjTCWE6bMMPUEu4aj8lwnKT3PZKQFAhCOcYAcT9F+J/ARdmxLoxH0QECG65mezub/vy8QNGZgB1C396ptMdOKMvKchZdN7fVqlc1Na5861Xg3XzBpla1DpCmERyyepMSfbu/M81ZlpHaf1CmNlMOJvJonLyyeflfR2/sWr8b14nh20e6P/CXvo2uwRCnNa7pG7B7cRVjljXvtqaKUthW0Dn9hencNv05jkJomBssLODY8Njj7leT0WgxVpWUMkVy28lhm2l8x1Foi4weunPAqOPRstHv7l1aF6DoEOypgK65wi6KDmsqouRe2JR4Fgrhope/sYoqP5cC4GbXhFceCuIlAW3FVA5LTLtS0hw9gOEMANWog7M3y48Y9+EYDqhatzq3XLt4Ds/6qa+Ur3qpNuISLUtlcsmPw1zsEHwZK0+0Ds7MO30a4TgEqGuGFUCLZ0f36cFw1UoralzKOBCKyWqv10qrfuIudxRAiX59TNXR4tUjskrLh0vhKBBnwZvWfUX3NZCkrtsx8H1L3/89Wcrcfbtr00qC7jhcqtxALAi62+tHjc+JgRo/dQjbyvxcNj9zadkYwdPGowATFYBIWj14vNP9RQpSfBMmEkEMuXywkvuJj3d/djz9MU6iJQt9kgoqRq1WpLk9Ek3P/zi/o9fwKF37xRUDe0S3HIR4u4HqBWqrl8lRTfD0mONVClqletWXAIIypAtcddOf4SGx/9HNtqWltXVIRs9tFyuO/anNqEWsr2zhW34mccdVf1+uBvPPFmtmX+nvv+VD62utbcLO12hTr1wOpHUuN381FZixOsJVeOCymlhZUsQmPwUypb8QmjtS2DGJoBK2nCMIJccLYA76hzs/Fr6/+ThfCvVlxSA4nkcIW+iamgD41pW/xH1i34MT0nejJjYeWJR4bPpxLpFpyR699Ca6aefbuuDDU6WQx7jAKjsGsjEDp7Yt+ctEImhYuJxWvfXn4TDE07CCLXx4WYoBQuC7/z6cm+0cKtwuI1ansE0ZLMkRmgFIDiXCJWytbMvTLbu+AjlYxe0uIN+xA58hnj7lzcx1ds9Eitw5ium+rpC45au6dmz8jmqeiIO2DeMJRSYRduCm96axb9+JH7wMww2f/AYc7IilaHIq7yAROQtsguFTyMrWeFsNbStEMPFQoyAYR0+uYCkCdnR7wthuUCYASPWCLV8C1FKdxNu+EHdUcJ8XRCEc61zodmx6t92qnueZ/zJu4NHXu+zjf6J4IMNLDT1CVB31DLdUZGNeZXwmHe5la5giq8r8fUbbxCbo+6UW39AjKgMcEkwdz9c5Zup4m+XQ3Pu6/j07wM2p5h5/k2b7Gys0U7sO8c/7ohPpUDlRgJqWtmBcXtevm3pqb/51y2+YOmekmIVwjC9gK24QlXrfPUTnydE9yvuQEuoSEDv3Hiz1r172fipJcjEWgCYXuIq3+wad8r3QU1vdrAT7pLKjQCw8Mr77k3tfR+ZHY8dKq4cA9Xt7wAELakb/+qS21Yv2r3y3zjw3JWCqYEWwuS0gKRJxPCXNc7DwPqntxKpZB9IUSuIr0txAYwn6oiv4W34Jj4fHL/gqeyeZy7lZrqC+Me+IeSiVtipakBJequn7Lf6952tlM94WJ70w7l28sBpom/9bwE5LY35/rGkdM5feM+HjyC1/yxi9k+CFGiBrYUgebsRmPwUEaaX2DnJcP5A5F5oLr5ZCMh/uw3Jd9+4hAyT5AS33ExyDbR8fv9+YWbRsPiG47jhhKvkRhT7cGYiVYube/e+/8/Smhkxtaj6C2GbXjEEOhLb4R742/v2vvtMqr8TxTWN8JZWre9v24m6eZeeU8hAJN+W10pGCrDId5CNaGF3cHiXQAA+9MUP/YPDUW+OUYOgdXPOPzIVj8PMpqoqG49CNpVFx+bnryZDOALg8MBzFGUtXh8ev+QGM9GtGsnITJqf94asnYa7EDubqAvULf5l2eQT0fHJby51ikHOkQbDgtP8xqHwiyUFvdAQWUSMrPiHkzQ4qCVyN0deQemslpy1kBBcEtQ1AKn4AIStCiJpgkiagKA8ted8njpwulR97E+VmoW3yuUzH4TgIFrrccI3ajUncpowf4fVue42b/WUj6gcaIWdLeHWwDije/vy8sXXVMtMUI+/CAKml0iBFiIA5qr+Qo/uOzu69uHiiefdN8btVpJI7DsHdmKUUrXgD1QOtIAwo/np83aPOWIFKibMv1MIPRCuH4tsX/MpALWou/oL6h+zEsJyG9HdF/irG6Fn+kOi7RMc8+M/7/YwHan2LddS6omAeXu4BYhUF2Rm+CH0QGld48u1x1wNLiSNtL8PxhwwjNOiVl+ocuOcKx54Pt32NdpevlyzM9EpBMwQdrK2dNnPT6fCcqd3vvwxVYubuZ0NSsW1nzLCZQhqgshpqbjhbVfZeBgtr79FARBX9RcgSgKCS0p48tOiZ80N3Db8EILKDWcth5WuFJnWZcLSgghMfhGhOX/hsq/ToRtng46pqa2CCyqU0C5BnOd0uMPMvZECsNDxHORiCBMoeJbyh118+9ZhWBicm/Nld1SLty8+8NE9qD/mRqiBUau5lQ0O3fbfoNIw3dbj9ener+dVTj75PG4k6pBL9IYYslIzrGy8vnf7SyqhwKiZp6G/ZdNST2gifOWNrwhhKwXbhf9TvyC+k478X1YQ36QDf/P9ObcVxRvaFZpwCpq3vKvWTlmmyx4ZvbvfRjqy/ywqu2IQeQOTXFvPucSYkqyaef7V3Bryo8+tEnPzmRjym7eFpYXqlv7hZ9nIdvTveHaTpHh7IGwF4jBFGZwDL76BEA+FXX6zTyLfVEyKw5RqpJCGCsIFlKSA442fX4NCj06hkr+dhZddLagnyjPtS4gr2AQ7ExZK+WaoNWsIBLVTzacwHpnhGnPcVcLOBojibzcHWk5QSysjTPV1CS06xRVu+AhQkoCkEdnXZcWbT4l9fOvL5XPOheoNtMjFwf1U9fYQ79g3Ibmj3NJCsbV3pVzB0Ri16EdXC2G5CFHjfp8Ms2fzSQDhUEK7BCtqBfH2DG7+983F837SbNLSqJLYhcq55x855ugL90bX3HsHCLWopCT0yIHTGqYfhaJgcbOdbl0mucLbZG9pTBm94hJf4zJYLatuACGcMDXO7VSVr6xse93xV2wNTPv+kz1v/eItYZte4q/YBML00mN+QexM58LMvtffIlTSqH/0B8QT3gozVc255SbUcruqZ72ojjruKiS+vhB2JgyqxgUhnDA5zUrrdoj4lmspU+MEkobw4huJsNzCzoSFmQpBKdsBosaFXLZDEHc/RK4lH0orkjQhCqnBghZqbUZQlQs74oIotcP1M4U38PDl4oyzlCnJ/e/f+qniK8Xoo346yc4ONuBbXIuG1LqEGZaeqqqceuYNiqdkr7BNr4OtExtOOIvE1KLW/qaPHkp2boG/vA6hMQte7t71IWrnX/XEt/Fxvi3V/b9HLjjfh/9qn/YtH8y/zXQJEHTsUdec19u6G5Lq7QmNngZtIIrObS89RhVvj8gnKg3ZpRHOLcPvKan9VHYFWoRtuUAKNxK5CK1cyAU3MmFvxdQnKuZdje7Vv5piabFGQgvZZMNah8PXQ3k66GHMrYIWb1iIJQrVlwXgkRgSYjn/DwGXiChgjgnDD6VkHzxjVjoPabIasq+Ty0WtQgCQSvY66suBccKK10tlMx8UkismuOkl1BUnRrpCrZz+CIetCL17nlw5628QlptInohId89Lb/zLW8Ejf3abb9TkVRCWiwUnPs9Kpj5BmBonkq8zsemeA94xx91WNuPUFxVfUSshhNuZ/omukqqkuzikcyMxihBJY2rJPr13y7VIdKF45gWzFaRDRcXFEFTSKhZcMpHxLAa/erAfxN3P+GBD2dRFD7pqZv3N8QKgXC0Ob0O64yjv/JsIESbMTkesBkG47PZ3yNQoCkxYcUnxpBNbstv+tYd6x/9HEGpxrge8c68pJan9p/B0+xIwV4wExr0Os3+SsA0/8ZRvpi5PBK7ybQhMfgpmdIrgegCCciL0AMqPuZ54x6yEGZ3imJLIaa5WboSw3A4epCQheXscMVLOyegbhy8/LuY63TybcAigLhT8FOJeucNChnNCSP7CJEPpSs6lkws7HuzYeHPnV//GpFPu2iW7ipsdjsph4+vQNCIohOWWVF+Xt2z8q7alFyMvhc4VNgLCOTe9nZv/tdQ0TFRPOQmJ3qYzbO5GaPxxVw2t0Q/bDIr/AUw8/NL7/8RDEN86OzmOzf7whBeDoxagY/endWNmnQSmAN3bnkN2oH0JG+oSCscBwrnlpDof7ndQoOrKdSlMt7Px+vIjbzpSYkD/urv2Mtk14CQ0O0VjCFzMF5NvqZiFY8I3vhby31dLGGoxcxz1HDjl7GqUJIiScHgLzvsQpXwLIUrSeaG4DGG5BQu0EFftp8JVvkVwW4UABLcUKqtxuXTa49BalzFfyV7hqVonbMMPYfh5/4bfeGZcdJNSe+SdsstB3znxdwguKJG8EbNl1VNK+ZxVcs2Rd0ssG6TuojYhCNe719zjG7/8Uld43OtcHxwLAnArGzS+fumvFSf/6TLG1LjbH2h3VzVAWIk6wS1XxSl//oHZsqrE6t91kVQy7nXmr9gkaFErlPA2AUElBZB8pXuEENRzxNWn8+5Pb+LpnrmgcpoqRa1qxeSnOLdcvukXzJb09lq7Y/VfiVq6W5iZsBC2otQtvRFWuoIIWxXMHRVSUSu46SVSURsLjH0TxkCDIFJWSKW7AWoJW/fDW7aDykpC0ECLoN6eXECvBCKnBXVHhxmD+eCe4ZtXiPxzlDvM/+1AkMPGATJ8UQxtyXKHXxRmJZKRdmkCwN63r7urpGEhqqaft8jWYhNADzusw+eJ5aPeILjELb04r2/IYw2ODbu/fbDl87tiBz+DK1CCyonHvN+y8WW5as6lzYRQa4iZ+H8EN+N/0DR8w0Kt0D7tG5sXUojt572hCCA4I4QIl79K2f/RvUeNX3TO1kRkb+VgRzNcRZXnljQsudk2UtWEDu99xfA/MixtHpKDg1DGDEqoo/smgglueiVP6R7FX3HSwGe/CbsbTorLRaNWC1svzldvMgRXDO2HSaFZxTCWkNNjksPpzgW3w/AnQznnshCCcc4VIbginBRqKffGcmE2KnfeXEKAcFA7b5RJQW0QZhAnqIaAuqOOvRu1hDk4lsrufqKW7YAx0AjvmJUAEUTYKoQRIHJRGy0a+5awtCClRhHk4AECIsCUFLJdCwgMvzLqhMuFPjCaygRCKd8szNgEwmMTpLK59xGjdxb11qwhSqDd6lz9VyU4doNcveAODiHRTOeRtLQxA8ndT5Rgk+QJHlBrFmyyDr32vBye9TiYa0AQJQkqZwhhOrN6Z8NbvQ5USUJSE6y4bgPSnQvhqfmcSK4YkSRNUNcgICQSrNnFswONlBt+uMu3QtgqkX3dhDIThJqCUAuQ04RKTvIXUxNO6A8zc7mcOgDnzwmBEA5a5GQmUttBjr4xMxMyjCoVlvoCyz3n55EFgIiRl0Du+XcOFRkuEkTk7QHz6+3hMCPLLatFbe1f/Wtfy+cPl8y64OVbXP7wdm7pxQSECwJCCLWFEBIhRBxumeZ0A0QMWxfmHmMIiTDXQMvHv38p0bkNtbO/B3dRWO7dvbZ44ul/m0ippIFQ+3+90Akh4tssEr9hsjocLf3/+CPnyrzuH0tE9dhGeIJl2Pyfu+ArH48jLvtwCVOcjLmhTUI+n6GgI0ABqJjR9GJCiO31eCLcNr0OSswl6gq09Lx2RpSn+1F1wRdF3Da9I6XQ32SQiYIAmZGOzwUe+ORbmGdCUMqYTpi7//+d6mF6LV0rJVTK5lvE4cBagIhsCZg76kTXEVtwLhNwiYDLDovNcoMqSQhbhZ2uEMzXSaiUhRCU2IMNQi7bAWErhJtezvViUHeU8GQtoa6YIJIGc2A8lLLthFAL8e1XiqLJTzuvFdNF/44rhK/2U2INNsA9+gMC00ukolae3P1DYsYmwD/hRQF3VOSs8IgZmSmIOwrqjgK2CsJ0wrUQqDooiJIkPFsiwHRBqEV4ukJIgRaa7ZkrJH+7oK4BCC45X5utOq19znVI5DgfjuLVKhQRCeE4FY9o6YcAwHyrP5KingeQyZCb0fCzPTQ6fMsu/RsXhBjuOkeYnxy+hBBOHLuhxSZ8+sfxG0bNvwSTTrlfzlmeaY6puMM/oLKS5EY2yMUwqU58Kw7oRL5Jiq8z0bnhlt0vn3OdAMOM7z+08tBnD53krTvRHHXUzxVH+MSs/5Wm/H+FMv1XG/bv4iAU/s1wopStUCple/eu+vfu16+88OgL7/10y2u/XzLQvgeNJ/8JdYt+WmJmYhPytmgktxcu/GZY3FYZIbbkqfjq3Y/feOO9L9ae9rdb/+g20n3TKZU0ONzwuJnuWtD95Kxnihf8DoEFNzNbT9Tkvea+lVL6DbBl5PjwDVm1IJwLQSXZFWs6tP+se/7912cICBQmgUgUjFFwm0PTNJi2BcoILNOEbXJQmcAf8MPr8iE5kMCkhonatRdcVW2Zhj9PthpO8hUsH2ALQmyWt9fOA7a51ZMT8SUowGVCqEmpnCbgshC2Ioa49P+/5t47PKpqex9fe582JZNJnYQUQoCE3kGqoFgQUVD0Yq/otSv2a/fauYqKl2tHRFAREUVEUJBeBKT3EkJISG8zkymn7L1/f5xzpjEpFD/fH8+TB0IyM6fttdd617vel0iUUB4QwwhxCiDBB0wPlhhzMja6RJQSUT9nzcqI7GRc4glgioOFa2piKvxgxDDCOo9B79AQyZTw0v0yTLlxIjLGOIQAsC4wonNFEABlAIwojrCkvn7+GHMyZWFAD0KagvrnG6AyFxK/MRF6BIBR/BQ8vudANN04XFqabszxVyRq0wIysQMi8pKjbMfcSaz++EYY+fiu7hgjyigVDL1EjATJPfHBuyr6dukK//rn/X14Y5aCUf26hTsQJkcBEQAqYNFReuzXe+pr982DzL43QmrBJZsOLX5taJ97NnXkpMSSSPyDgREEz+JPiwHB3MnMVL+5DCJsEaVfvPUzRpH8Hr3BYnfAjkVTwZbWBQbcuewSXtK7AyHk1ki5KGOYUSKJCc5iqiH68fw5e557/01XY1kZrP95xbThA4e8rvgaO2GMNaCaFdvTd3u3TW9yr/gXZN615yY+uXAB1fwuAE4Jo8fxswWI5CeEyQoYRdaZzHygsdoU8LXbvGfHw89/8OLdW7f+CYLDAohDoPgC0LVTT3j4lgcrJYvYSDRN8nrc+cVVZbB06zIoOnYIIAAw7LxRsGHuKi5sLkP5UKobJcFFRE3xuyJNOXVtidgbzDBR9Ak4xohIKRUEQfQgztIQX25btRNVdhKNSJjDqiHBRRmjPC/aK8PHQvnoY9P/1uXwGWaMiLxoqwYwA2+8z2KYqL7MMLDLMCdIjeHXmNcgDjMVYhdwPJkyHcDVVNkZFjI175XhL4o5GRCn6DgSw2AEsZCEv4nxoIgp2BiKspldsDiU5djuFKWaRZAST1Tumf/H9i+uGz3o3l9npxde/IAWqO8CmA9QSiTRlnzks2+/OODxB7MvG3nxHT065i8DDoAGfZnYknBSC/jaRbYkjcEogZMcpU1lm148/svtUxjHQ5fx7y0oXffRtZbMkZAz8pmQCUu8oBWZ8bcY1GIMW3hggBmwMFJqvjjSAqqVUsJkRTFKecTxwYKLn5m974e7bxt5+9vrk3O7j2go3QcVO79e3mHkE4mar6Y3cIKPRaRbgtVeCUhyr/9r0wvPTn/r6XVbVkNGdh5Me3WaOv/Xnx/v0anzokS7rZoSzQqYDzB/fZeEvvdnyEd+rvKsuPfr1EkrF+hya+EdPiyiEp1WhqbG4syiR4NKiAKjgt1irb10+CX/bAp6s24pvnVcijMFECCohmq48uIr4L4b7mkX+27+gN/1xNtPVn228HOwJkgADGDD9o0v17jre6Y4kw5qhFgZZRhjpCGESF1DffcUR2LxyIFDXjfRa4wQXbNlzX/cgaY8p91RzCjDvoC/nchxgdHnDXmdEM0q8HyAF53FgYCn/V97tzy9ccfGJ0trykGjBATMQ9cOhfVD+w15vU9hr5miNaFcNdpfgBDleEvD9r3bphSVnRiTlpyylxAiAgKghAo8zwcaPI0FnXLzl/Tp0uMrVQmkCbzUuG3v9ofL66oHJNoTSxRVcfAcF2RU52i4m7x5rtT0HUP7DHyXGHZjHC+5/9qz/eHSmooRiQmJJUTRpKAcTHY6EovTU9J3Hzp+eJLT4SymlPC8wAcwwpqiqA5PkzcPYUQxQirGWLOIlnqBF3wa1axd2ndalOXK2EY11Y5w5D3Xd0jqrwwNziHEyVhKPgLIbPmFOwp6aWCM9hv/DlOSDSo8ay6dDy1anuMtDUHPyeH7vr9rdIeR90B6l7G3a4Gq/ogTfJQyLEj2ymMlh685UFyU++6z/0HepoaCp6a/VXXHhH/clZ2atnfb9rVTLxw87GVN0QFpZEiq6cdFhcZ9s6Zg5ofU7jcAlZuyqacc2o2/vyMzSvR4HcFT+EQtAYwxP+MBAUXxThmdfuqBMKcwSvmMrpfdedDR4bayfWtH5A+aBL6q16Fm15eQ2euay0R72l697tdRe40h+t2PPyzdsG9H74+++BRA0aD7wH6w8vOFIzLSszcsXf3z9599/+3aJ+5+MI1q7nyMdaIQIqo96ZIZ/2z8dsinvi1vyrbBzwtM9mTBKbZV0cEgejItUoLN2KlYeJYBEKKEaBZMKc/zWBOsPCCO6oQMiQFhChBCRDnozsdYpz4zxrBFstZ++MJ/hSPlR9WT9RVAtGByZW1V/9c/mzp2T+meCTbeCppPBU7ggPAULuh7Adxyxc1rEeJkSk2JN4DKmspBMxd9OXLjvk1ANQYZzkx4bvJTRQyGviJKoqfJH0z5dO57yndLvxO27v4LBnTrDxMuvQrSUlJO7j6wJ/vFD15JkXFw2rA+g6fdMvamvTdfcf1IhBCV5WAKRoh4vJ68r3/8+uJlW367WJAEYBoFEqQACGDchVfAAzfde4hRylNKeYqwVlNf3/XNz6ZO2rLvL7BIEgBiwIIMAr4AXDjsQnjk1gfDSD+jAqVErPc0FM795Zsrl25YBmqTAsn2JHjl0X+f5DGiX/7w1ZVL1y0D0SoAljgghIBTTIYBBX2Bt4oACKC0sgx2H9wNSARQgj54+7F37n/izseRqshJfAi9Z5gB1oDKzsYVN/1GvCeAEyzAMwqOi+a+iFxD3maq1wWANRTRFdDLpGiRVBSlz3HqDgoR4/W68Yro3bvgrvWcJQ0Kxr7RlcqNnfTyCFEAKjDEBx5947XZf27ZAEP7DVo+fMCQ17Yd3AOdcnJfmnzNnYUffvP15N0HDl7/yJ0PpCn+uu4cxynAKI8lZ7G35PdP5co1YE3KgtSu4z+s3TDt/vR+k72cxVnMqGZBmA/G7/zp2UFrPAQGgE0qQUjjgVKK2/rFGIPY783/Y8b/EaJaGGNQc/SP6atez2RK6Tfr9s0ewta9jNjx5U8yRoJOpenkUNVf1VduqhjIaFPmwqXzVkEuZv0mDGdr/1z1zrzF36659sGb2M59O+5bsnrpV6NuHMd8TdW9NX9lf9VX2V/1V/VVm04O1bRAsn/vJ8drPuBZsHzDS4RSXg16clSlKVNVmjI12fhSmjJVuSlTU3wuTYn8Ps6XHP0lB9ztGWPw0x8//OIcnsjaj8lheZflMPtwC3tq+lOMMQYBf32BKntyNKUpkxHFrslNmYwq9vXb176RPSaf1daWns8Yg5r66t4FV3ZlycPSWMaITJY+1MXajcxiFTXlgxljoAQ9OWrQk6PK3iw50JjPGAO3p65LwYSuLGtse3b4+OGrzWu+59Cuu4dcP5RZ+lsY10tg/5r2L2b+zPwqKTt22fl3jmSWwRZm6W1lEx+8mlXVVgykWiA56K8vYEyxM8ZgxO3ns8QRSSzrwixm75/ALrrt4tB7KUFPjqb4XIrszWKMgdfrbt/9ip4saUQKy7ggk6UPz2CJfZPY/iP7bmaMgRw0rq/SlKkEGvMZ00TGGAy/cxSzDXGy7fu3Pay/t2JXZG9Wzwm9WdKIFJZ9cS4T+ljYo28+any2/jpGCf/nrs3PDLlxBIOOmL3+0VuMMQZBf2O+KnuzVNmbpcneLFXxuZRAbbea7weyqi9drObrDqzuKxcLlq16R9WoRQ2625u/r8r6/Q9/ebM0xecy77kaeha8WVrkc2M+S4rPpRj35/iGDxp+eQRY3bHV/6E06FT9VX21YF0XxV/TkxFv1l+71712y+OTWeqQTgzyRJYzoiv7YenCX/RzlB2Pv/UcW7t51TuMNGUq/ureWqCmpxao7UaC9QUVv17Dir7IZvVbnmWB4jlbyucNYVTxuSglvP5lrrnwv2O/WvpZvK82dRWaKx1Cs98McLifyymMEjGt0+hHElz94fhfi0fkDbmxUZBsULPna/BV771Dr10ZxphTVL835+rLrrrqjuvvhM9fm/bs+YMveKLR687PzWkP+bntVyYn2MrnvTt9vEXQgbVQ1EN8gAUbCsVut/eSuk4C3+93vkxldx7iBB9QfaePVFaK3BmgudrQ7AKgU7UUKAOgGgWgDBgFYASAUhoBQGENYcFX5/G0L62uGEzUQOqgrj1n3XTJ9aAxrGmK35WWnL77hkuuA0+jGzBGwAsYGr2NsGbr2rcIpSJlepYFCFGE+QDRgsn+YCCtprIGrht9LRTk6dbee4v23T7+sas/PVCyH+w2G1w24lJ449E3OKIFk+WgN0cOenP8vrpu7bPzl3387Ie3JVtTIcWZDEs2/go3PXPTVo8/mMKLtuqAvymLMc2S5kwDVVEAYQACGqSmpQJjlA/69YwMQAfyAv6GgoSExBO3XX0zNAW8gAEBxgBBFoCNuza9QCnlGdOsJusUYcGnKoE0v8+df7K8AiZePBH6dev/QSDgzleDwWRKiORMTASqEgDCgAEFjkdAKRH9TY2dFNmbo6rBlMG9z3tz3tSvxjrtSdAU8Ednf4xhkxOCENZ4QQLRYgHRagXekgCY44MG7M1BPMETZHILIjgyLGKeJXJ2wXxmqGbhpcQSb+XO+/b9+EhS57EvQkr+qKdIoLETQpysd7ywSlTV3r1Dp8VfvfNh4rYFv4+77qoboGzfQbj1ifvH/ffrjxq+/Xnhr8mJiXD+eRc8oQSbsrAOMPNYSCj3l/y8QGvYC1JyZ3B0GjPVv3/uIGf/R9YiwVYNsRJpbVi7bczxAbdGPGoLhqCXHXDKjepyxVt3le5eCbzFtTO9cBRoTZVQtXXGezrX3FCJAQCmBVOm3Hrni9/98tMbshJMHj967O3vPv0655AAhvbr+2FmctJRqiqJupNuRIsRIcIUT551+NSRQBVoWn7PUeAtPoSihVejx1NbzqFCA1AoWszVQMKNYGByppnBWMOaoql2zIneWYu/2j97ybc/cWLiCcooP/WxfyekOZMPM0Z5SmTnTeP+cZsrNR00ogLiEHBWBN+vmH8BBgYYG0AWA6BEH5BZvXnN243VdXDr5Tc+Shnlm3zu/H++/M9ZdfU1kJTghIA/CA/ecP8chBDVNDmJ5ziF5zhFEq11ctDTvnunHl+NGzEW6j31kJ2ZBev3bICn33vqKIf5gNkC1FQVsJEiYwzAGNXltDhDjtz44jnBR4nsvOny6y/JSsmGYEAGhBCINgF+WLmwkFHNyum6gDxjlCdUswhiQvm6vza+dLzoGDz0j7tfZEyzYIRVjLGGOT4AhkkYAgAOAXAcDxhzCi9IboyxhoFhNdhQkJeTv+zBux+A8toKCImZUNWudz6IBFSzMqI4EIcA8RwgjgNeEg1VJKofEyUSMCKZhqwIxXBtWHzmDosQ8NFrd8FHFE/e9tnXfpjc6XwouOTZJBKo7Wm4lUcMTCEqidZa2e/Oz2vXbvO89z9N/P7Lb9anJiXBw0/dn/Tu3M9HTLl1cndNbijAhlU8YNGr+ctGeg992ZshBs4uE71q9a57qErB2vkfl+gzC5zCWNsWPYvs5DQzfhC5APCZR5OWdNowpYyIjsxeM9N7TYSi9V9c0H7QdTssThe4j/wCnuOrp3FS4glGicRhTlGDvszePQe+60pLpxdcc0n9X3u3TdGUhgJVkZOUgK+dqqp2MJyleY4PhL0ZEAWiOEBwFtsunfm+VjQf5L/ekZHoqASmWSOZZIxFZgjNBLgonUYDZIqsyygAZUw3vzUgaIQQ5TjRY7MlFRGiOOb8OAfsFptxGQSfqshOxoiEEMOaEkgr7Nh97uWjLoOmoA8wRuCwOWDt1jWw68COBwXBWksp5RkwrLdKiPjFD18NHTlkFPTq0nMWRgBf/Dhr37a9f0GSzQneJg/k5eTB4N7n/YeRYDLH6UNWkQGcMYYvO/+ypcAAgv4gpFiTYc6PX8P6rWunWixGpsbhqBlYhHHc4IkRopoiO7Mz81aMHzUevF6PcQ4J8OeuTbBxx8aXeNFeQQiRTLNSAIAvfppz28A+g2Bgz4HvEjWYwmFTUFQHUBEGQFiP3My44vqtw6rH19jpUMnxSynVLPdPumfEjWMnfUaJ7MSC5OYtScX6V3IRlpylWEws0e8JBoQ5wJgB8LZqxPOUsyQXY8l5EkRnBRITK02qOosNBiiCqRjRUAjNMzCGOcFat3fBP48Fm+qh7/WzxyCi+zcgxMkIEOVF0cvzgo9RzcpAD6Sq7Gun+BoKrh1/7WU7Fq8YMXTIBfDqA49+Y7cnnoji2Yj2yoa9s3/21x4GIbkLWNsNertp75wke98nP0aIU4zsBcebSm6RcxAe1qItiSDhNmUAEb+DmjV/iIy2TDd1YZTvcslLA2pOHISgz5PXrvcVwLQAVG754Eai6tZvjDGMOcFHZHf+/dddP2LGq1NfHjt85NNAVDvm+ADGfABjHawDjLU6tzufMIbNS4Cw4APFmytkDn3FdtH7Pnnzv0AtXTEdSc6TJtc9LLvWxkwhzpgrQlgjDIBSBoQAUJWBEpQhKAeTvX6/a+/R/bff+tRkz+7NO0BEvC9MkgmPnTLj75uvuOkDXhKAAAXQEDTWuWHu4nnT9MhPJEopL0j2isPHDk1au2sjPH73Yws4TnIHAr7MBSt/FKx2KxBGQdYUKOzYFZKdqfs1k6AF4RQYY6whRPnehT2+SnImgaoqABoCVZXhx1WLpwC2NADiAxhzIZGIqC6M4VkYNeiFEWWMiLeNv/nJBLsDNEIAEQQ+rx9mLZz9OCA+iDFWARAVJVt1dV3F4GVb/oAHbrp3L8aCj9AwiBepbKWz/Rhomgoa0SzBYFMWJ1jrlq5Z9d6bn3wwA2M+mJGatvfSERc+SCiRApU776vZ/J7fvXfmAe++mQf8B77Y4z848zBRvEAB68EFYaDliz6kx+euJ8VzN5Li2VvJoQ9LyImf5oPJhzFp7lGiOkYLM3RgRpClmpWXHGXH173NKnbOh4G3L/jAmpSzlqhykm7EQnks2qoPHjt+6VeLFi7hJUs9IardKI9lzPEBuam+S4ojseSTN6Y9cvHgIa+RoDuf4/TgwYmOUl/5lqfq9n0HlFnB2f3Gtb5jv7yCnT3AmnfJfUyf9I0gIYW4FfR0y4VTqfuIAgOMTzcziBs8mDllGLmdYEoZ5cWEjO3tRzzu3b/i4xRXt8sX29I7ge/kZqjbPXcLb0kq0hWTGGaEiJIg+Ab07f2Z3jaK1GfQUVNOkhp3HdwzeeoXn+7gLan7KdVJLsAJPhas7yr1uK+d1OceCPx+/f208cg4JCScBKqTd0ITlBCJErc15TEnOwEIYaDIKlg5OyxctggG3zyifujNF+7vfe2gWd+t+AFwogiEMT6qx26UFRzmA5riyxwxYMTzg7oPBrfHC0ShYLMlwM9rfoaausqBgiA1UkokQHzwqyXfzclulw1jhl/6TwCGT1SWjSwqOwYiFoESBqqqQWZKJkQy8VCUtByiTFPt7dIztqWnZ4CiqsCAgSXBCruP7gJN04VmCSFAzewnatuEkAS/qTaFkI6HDOjR/4NR540Cd5MXNI2B3WKH3zYuh5Ky4st40V6pEd1Je96yH5dbJStcc9H4qygJpGIUzTikhAHVKFDKQKMMLJIVeI4POp2Zf3l9nvbTvvjvIMEIWKoqO2W/Ox8JNo+7ePXLFUsfk+rXPFJYv+bhwvq1j3X1bH4pRfU3AiGgBxbKgVI0G+Sdzw8K7nx+kLzjhd7BrU+5gvumT2AIa3owMDoVLLo8YEamYKpoMapZeYuzuOrg4u/2/PAUdL/6XTm10+hHNH99V8QJPn1Kl0hBWXG8P3fmrG9+XdSbMk4Gg5hkcht4ng+oqpzUq3PBwsisAyGsUqraS9a98aLPXQ729hcCb03bW7/7J0gc9MI4k+OjZ6eRBLzTJRSfurGjiNIftzWqtIXYEBUsqM6YY5SIeUPvd2nMClVH/rwye+B1gHkeqrd/LAVqD16PBVs1ZbrtFGUAil8ntiCDPAOM8izE9aZCeVV1v5fffB1+X/fb57w1sUQjmgUxRAFxMgs2FEiDX++MU7qD9+cJC0FtykacIfsVokyHJd/jgkwRvITIjYNShjWNgqYxYAyD1+uDYb2Hw+xXP3tw5sv/e/PLVz/Z0atbD6BIBV4UTfccIaTZZwQ4QijP86L35jE37Pe7ZaAMQLRYoKj8OHz/2w9LMSe5EWI4KPtdXy/7HiZfdTtIoqUBgPKl5SdGN9S4gWkIiEpBUygkWBOiJW8iBsR0piAVrJK11mFPBI1RIJQBYhyU11SDx9NQAMCwqhKghOnZD41WrorCV4w2HdUZeMqtV96yRKMUCKXA8yJUNlTD/N9+WIoQ1hAjItFk5ydzP3fccPE/wOFIKlIVJTEWzCUqBU1loKoErAl2WLVjHTz+7jPs9mfuZgMmjCjZvmcLWJNs5l0QOI4PcAAKL1plZBNB45JBxsmgck6gfCJoGgVNVUFTFVAUBVRIAA0lgsrsoLAEUFASEGwHc9guElw0Nw0TVDQHmSghIm9JLPFU7r57+xfXTGo/7DbIG/ZIguav6a2XsvrviDZHKVW9ua898uSwCwcOhjk/zV8pWlIPUKJZzefN4BgQVZGTjJRLZVS1c5bkI6WbPyuuOvA7gJgGrr43fFC+fvr9Ysd/gJDU8VdGKc9i9D7OiImITn0P1pKmYmukhlMiS6RKC8ZR5hDmBcUcH+xy+dvTDq6eBda0rkuSOgwB1X0CKjZN+xhhTkYR45ccNsUsAHhR9AJjmFHNigCAEkQ+/eGHTgAINu/cfgvGWOU4nbFnEokYobz14q/GUM0HniXXH0NY8AEYajmR4NApSYAx6szMvnbMxWIARDXKBYqAqBq40ttB3679/je8/3lTb73y5v7z3/pmYoItGRQ5mBgxAkYJo7x5XTHHKUQLpE4YffktndoXQJMcBEIBOCbC7B++TvP7GzuJkr1yyaqlX9ZU1MDt428eofM2sBYIyk5F1oBooB+HxgBH3kIUbTgKkUNaBIFGAQhloMkUgl4ZNENjEACBRgAIBdA0/Ryjp/4iVWcM2jGRnWNHXnZnr059wdvkB0IABN4KXy78GhoaqvpLkq16/V8bXjlSfBzuuX7yDcCIaJYSYcCXYUr0c9HMTEFlABSAQxwYnufAiWLkSC+HACiiVAh4FPA01IC/sQZkTw0o3logmgqqQkAJqqAGFJDdNSA3VoLsrgLFXQmBhnKQvY2ATcZmZMCL6DQhZDwDlIi8YK1Tmqr6//XZuE9TOg6DXtd8nEKC7nzAWEWANUpUu2BNPrJuy9YnK2rqu6QlZ216bPL9uSs3b+pdVl58GS+KXmpsDmaphBEiDPRnlhPtlU1Vu+45vuY/mGkaZA28DXxVe+9oqDwJGcP+lQIsrBDWVo4Qa2H8OVpdLAYnalVZJd73YcQy9v/jgBpYY5SIqZ0ueMLZcQwcXD1zXO7gyYvFBBc0HvkZGg79vIC3JB9hjIjIQKgRQpRQIhaVnBjN2+yVPI9VMSFj265Dh69dt2UN3HnHZHjhoefR9t3bHyaEYcwZqkaYDwBRHNiSuj/xyh8fUcrXgXvFvTIW7bUoQocx7tx7bDsyzhQkUABKwoAioQQopXwgGEzx+RoKCjoU/HjFyHFQXlFlXDOsAjAsSvZKjsMqY0TECEBTVXtKSsb2G664DoLuJqAaA4tohW37d8K6bVueRlhyf/DlJ2PHDrsUsjKyN8iynjU5nSlFvFUCDWiorRMIytFs2ggqsLnjUUqFgF8BouiLT1YJWCU72KwJ5cYuBYQBEM1sp8YR24t5iBRVcVittuqbLrsOlIYAaISBxFlh/6H98MuaFZ8iztLw8fdfPTxy6Ajo2rHrPFUxZMxiDXQAAWEAoGEINPhg9KCLYNoTb6KZb3yMtv60tmO3wr4Q8ASMKlQ3/yVUs/DO9ist7YeDJXsU2HIvBGvOhSBkDgfCOAgGFQgGNAj4g0Ad3QGlnQ+8awQI7UYAnzUauPTBURlhaNQ+ZtwdGOV13EO1b/3siq28KEG/Wxf0AqpZdaCYUyhjmBct9UeLD9w44b7bnr77xX/N+vqn2bsamwJpd0266c2ZC+YuxYLUqO/wZtZhYii6ABBgTj6w5LkZTbXVkNxxBLi6jJ564Nd3Hbmj3/qM4y0NjDVfHjQ7ThBHEjF2U6dRrzU24VheepvwhCi1GAPJRKanfczrGRhqSZTvPv7dPuun99+V06dyUNZ5N8HxNe9DxeZ3htpzhgznJWexbqrJKZQyzFsdZT/+8fXWn1cuh0E9eoErNQ1+27kRQOIAA4Npn00nc376Do8eOvTFt//1QmemqXaEAABzClOasrmU7nMSJ/zYrfGHsffihGw1cdjLHJE9YfvtGApz7Bh0BEDKhZ8aDBRQyLYLYQwY67Uoz3Ey0WTnXRNv+dgX8LVjTLMgjDVetFVv2rH5mc7t85emOp3FlBIJY6wxqtpvHX/dDR/M+eTbgCqDyAtAQIPvfv9pco+CnrM37v0LVn+1+BVgus4+UMXRMav9787E1Kc9Pjcg4AAYB1U11WENiUi6ufHFc1ht8Hhz671uAIqBagBUVaGgYwHY7QnlQFU7pXrxTBkAEAgh/dGDQeEpQkGyVfNEdlLNlzlp7JVXvfXpuz95FB9Ioghg4eD7lYsGXDn68oLFK3+Dr6Z+tASA8pRSgeOi5xUQMEwBAWFIz0o0BIqsg4pN3rruSUkZ2x++5YGTyzeuzjZwHyJZbNXANKuzYOxtyV3H+/RAIfgYICCyO+/w7OFHtaYy4EUrICaDa/Abz9qyBk8lRLUCIKLPw1CeEjkpesLXmJ5ExiwLozwCrCFBcm///ErVU3kERj35502ClHBSU7y5RpsQIwQgawx//u03s3NT0mHVjk2was2S3tiZsmPMwJFQUVsD/7hs3E3dC7p9rQZ97RBgNbTnUNXO29J3n/jzo4rqfUuBsyVAl4seWlm8dsbTCXmjIbXLpf805xWa6x6cTWcQYUwjRn9NgZS2vyGCOOh7FHEjznsZpQNllJcS0nd3ueyNbTsXv5WZ3PGiGYk554G/ej9Ubpy6hBOtdSGFGAQAmuy85x/XjezasSM8eOsdt4y7YPSTm9dthv49zoMpt91/y4j+fd77+JWpb/bu0uNgbU11X16UGs3dEXF8gAXru0o5FzyRdMU3K5s2/hu826Z7OCmxTJ+5j5C/ZjGqN1GCKhFCK8a/qQnxMgwsHBYxhzmFEcVx0dDhL42/5LI7NDWYwvGCr7a+rvtdLz/2il9WkzAves2BGUX2ZRbkd5k//tIrQQ7oKTfGVli+eiXc88yDa/t37wPD+g19VVODKTzHyYoSSMvKaLe5f4eeoDT4gRIEgHg4XFwEiuJ3cbw5TWhcAxPMxILv+Mmy8ytra4HjBdAoAqYxGH/huP0IcTLTZKemEABq7NQMAaUo6oabAiOEUp4XbdUff/vF8dVb/3weIcHXPqfT4mvGTgTVr58DwhbYtOMvuO+ZRw63T8qCsSMvuldT/C6OM+i8KBxkGCMSUSkAAaDYCEoaBZ7jg5IouQlRHOMvGnPTAzdN/kDTgskcL3p3Hdgzec+hAzdixMlEDaZQTXEQxZdJVZ+Lqr7MYFAGWdFAUTWgRANEicgYw0z1ZYIWSKOKL5NqhoVfyEncGHgCRHWQUf83J9or93x3h1p/aDkMfeC35+2pnRdpiidPJx8xjBjDGGENUSXxhYem9NmxdGX2gcXrbpk5ffbBiRdeDtt374GdWzfAs9OnTadM9EbK+zFGJE5ylHmr9kw+uuLVNIQBuo2+F7RgY6fyA1ug8Ip3uurZcvQwWFsoyW1uDLBTkXPc0geYEZTFlgix9UxEpEUx2QNEMRg1S86AWwbaXD3h6PrPH8wbcd9q3pYCdfvmQ/2Bhb9w1pSDQPVWIdUUR4LNVv2/F18vzExP3b9+65/P+Y9WwZ3jJtZ2K+g+d3D/ge8OGTDg/dv/ceOw9OSUQ0wzGXLGgWLBRwO1PaXO14x1XvZZUf2KKXbvrpkHOMlZAlSzmko6YSk1w4orZkQWYqfQiE5OAsKAaRRMFp+eMXCKomoWJag4VEV2cpzknvrJ9F0NJ6shx5W+jRHNikKmoXo9fef4G99HCgeqTAAjASrrauHXH3+C+6+9czdCWCNEl9ZmhlT3gzfePR/8BIhKQbRY4VBZERwqPnYl5iQ3g0gSij7CDcApa/9cN1WurgNelMDv80JBxx5wzZiJYzUlkIY4Psg0Y1Ey/WIgk8BqvA8CAEopjzEf8AeDKW988E62pmoWU0T3n5Nuf1TgbKAEVMAKgsZaD8ybNwfuvuk22WpxlGlahPJ25LWkRKQyAaAMKEIAGINGaHjqkGjWdqmpB0YPHfaipvhdPG9puPvpR2fs2LdvMidY6xggYg61IYQ1hEUvoQCqqoGqauD3EzA/GyGsgmEoDBG9+Uj9TX196MNanJhQvvfHh9iJP7+CQfcunZHcfvCbWrCxE8aCL3J3ZoxhnucDNovoZUS1d+3YafGdE2/p8f1/P007unr9oD8Wrfzgmouv2MZIIA1jREK4BcIqYwD7f37iY09dFbi6DIcO51377K7Fb+UVjJu2VLSlHIrMuGM/s7WhphY1D1oYWsQtCaO02KJoLntoFpBEusglY7jPNZ+MrDywGoK++q65590MwAhUbpw6SG44OkEXZdXl3VVNswpiQvn6LdsffviVl5LS+3aCiZeNuYsqDQVyIJCm+L05iq+hkDLKR9ZBIeoxFnzUXzXA1uP2ns6L3oaqX+8q9Oz/dg0vOYt1kdaISbkIrTwG0QMuOiWXYV25R6+zIUgAMwQaIRaNMkwI5TWi2hljHGVEsiWkHli1adV773/4HnRqnw8cxymEqHYzgGKODxLFlzmi/8Cp/Qv7gerxAScKQDGBTgP7wIQxY28imt+FOX2H4Dg+oMq+zCvHXHndXbffA4G6GrBYbRD0euCrn7/7HCGsqariYFQ/fkI0C8ZYI0SzfPXT93ZesoESkIEXBPjw3+98mJhgq1Q1zUqR1MhjHkBlAJoe6DieA0KIqBEiEapZNEJEQjQrL1jr/jPzv1UnG6qhoEPnRUBlpyr7Xf179P3g/AHDgfh9wIs8EETB1a0Arr/ymosokZ2YC8uChWTzAVFmAJp6maKXKxyHgRAiUsowIZolKCuOJndjJ4st5dCXP8zds3XNWujeucs3oTZchDkJYD6AsQiEYQgqCHxBAI1EyosZdbv5rESOPqPw//FSQvn+Xx5nx9fMgEF3/7QwtdOFj+piJ4KPMVNnM5w5MUp5QnQRFzXQlCU31fRWfJ48uyR6Rw8Z+eQtV98wEAxdRb3806y8JfnIsbX/qao/sgISU13Qe/xzs/f8+uYbCdnDIav3NZdTolkidRLjLfY4Kuln1HFoEVSMC0603J6PyhpYbDkRSVYy2FhSYs66zmPe2bx70WuZaV0u/TCl8wgINhbDyXUvz9Yt2zjFrPeUQH2XS0Zd9NBVl10Bw4YMg3aZnRdpquLgMVY5hDWMDUEOg71IDNAzTDgRfNRf3c858FEp+aI3oXzRTSMa981bw0uJJ4Bp1lDb3fSIjMfQw1jDvKBwDIDjOMAYA8fzQIACz3FBmy2pSLI4yiSLs1iyOost1uQjv/zx67fX3Xv7FEpUyM3LA0CCjxCdc2FeG5VoVkG0V06+4eZKAAoCLwL1BeCmCZMgyZm2V1UUh9muNHEaTQ2k/vfl/6Rdc9UN4Ck7CUiwwaezP4U//9r4ks2ecojjOBlhThYFwSeI9sr3v/zQt/3oLtCAAvapMPftmasvHn7xA0G/O18UOBljThFsVuAEDjjEAUcQcJgDjuMUmz35iGRJPCFZE09YbMlHZs//atcb016DDp07QmpyyiFKiaQR1Y4Qw3dec/1mwAg4qwQgB+CaS8dDu4zsDaoSTMHIMN41yi5mME4ttqQiziYBx/HAUwwcRWCxWI3PTiyRrI4yqz2pKMGZsX3JyqVfP/L0oz0T27kgKTGpCMAknYWeLgJAea+7DnwNQfA2NoLfHYBw4Ijkn4TLhNB7mPRsyVF28Jcn2LEV78KAyd//ltF9wjV6e5EPhHQheD7ACxEivwbNXTfdQZQXBB/mRC9hiKr+hkLFX9vTBGUZ1ay8Namo9sjvnxatehuQgKHPlc/6PJXHxlUc3A49r/qgMFwqoNNd4bQt4wYhceCYdYoQonzkCGSzAgttwBZYCzoSp5i+Us3Srt9NQ6oPLGaHVvz3/sLRD8321R65zVP8B1Tt/OxY5sBHEjR/bU+EORkxhpnqd8144ZUxS9ateY9qTVkIY40ZFnCmkAUlRBRF0Qu84ANFcSiaksgZ8lUICz7qr+mdet6TEtM0ufSHG0ZSVd6V0ve2PprszgdD5UdHfY3BKONmKxqR9u7b+fA7X348gfj94FcMGJ6nMPePhVCQ35m4klN2AKOgEOI4WVVVuPzPtbB+w+8AwAH4VWiXkXmKahMghjnMyZQEk6+fMGnkKx+/d7hy/yEQnIlw4+UTb2BUs3AcHzBKDMJAF+RkVLMKmFO+mz4r8T89+3mmzZwBdUdL4KIbrnz5o6kfTLhy9NgbrFZrbXl9TZ//ffnpH1OnvQ6QYoMRA4fD1Kf//fKwgUP/LQe9ORwvehu93ty1m1d8/MfG1UCIAh5vPQBVYemq5TBj9id1GRmu7aoi26uqavv/sn65tHLFLwBeCslCAjgSnMWa4svkMVaJ4su8YvTF9+dkdthWVnQQQLTAHRMmPa13jrAaJWNujJi7m5qyftuw5sNdB/cCqEHwelQAXoNvli6EgtyOBxLsUrlKib22tqHnqk3r7ItW/Aggy5CS3xlSU9L2MqJb+oWeU0YFhDglb/RL1STodXG8oAKjgiW5w+9Ukx0QV2UpvMMjhCgnOcoO/DyFFf0xHQZO/m5lZq9rL1P91X0xJ7mBUZ4SzSrYkopOnCwd5fa487sXFP5A1WAywqb7eIijIZvjxAhjlYWYgETCvKVebqrue2Dxo3coAT/kD/kHJOX2mrn2w5seHnDjt9NEW/IRSomIWlOFOkdchMj2O2MMtyqhdiYf1joVWv85kT15G97ve7T7pQ+AxWavPvb7qy7gJcgf+9FsR/uR/yJBTx4yTFw4Thf2oJpO0WURkR9jrGLJUVZVXTG4rr66b3Zm1iZnUtpe1d9QYNhh6cdEicjZ03dXb3xLLlvyPOReNaPWNeiBdE3xtDf68VR3l9Lbn7wguY8cL7ry+ffenOP2ekGSLIAYA4QQIIkHyih4690AGtN3GR4D1afnwGG3g2CRwF/vhntvumPhlZdccYOq+F3YbL0ZuoAGTblyxpcf1fzw/YKU80eOgleeejZBVYLJCGEtpPLLABjo6a8JgvKivbKkrPiyBYt/WrJ0wwp86MQxcCW5ICEpAepq6sDv88HwvoNg4rgJi8dffPkNHIdVOdCUjTAnC6Ktev6SH5Z/+fVXF2BRACHBAsBzgBiA7PGBr8kLFocdABAEm3zASSIkpaWAXO+FoQPOg+ceetKqqXISQgCaptotNmfxx3M+P/HV3NnZffsPgBmvTU1hlEiMhbsTxoLhBdFWPX/pj0u/+uGbC3hRBMDYLPNA9vpADgRBstuAYQRBrw+YokFSuzSgjELHnHx4/5lXkxjVrFHyYYZPIy86yqKIT1owWf/d8L01Oya6yxIREeYDnGCt2/P9Pax046cw4K4FSzN6XHO5Hgx0g1vKdEJZZb0n7/Jbr9l43+13lvzz+rs7BLyVAyXR0mDaCWIBq0SRkwB0zCKsn4koAspjyVG245sbPRU7foDkvJ4w5JZPX9wy94FXUjqPg8LLXkXxugrnQiux2d/Ry6aQdfyZBYR47cU4gxJMlz2mcSXXGOER5pSaIyun7//hpoeHT57zYc2+H+4v3zoXrKmF0GnivImCLX031RQHYKwBNQZhkNkTN6Ic5mRZo8KLH76/59Pv50Kw0QsDe/aGe2+9c8etE669RAl48rAp084YBiASZ0vfVfXndF/pkidw7mVvQubwfyFN8eYgM4MxWmJmfcoJtmpdXoxIuoFKbHCjPEALN5EGkzVNtZsCopQQ0dxVTOMaXrJV6+9BRFX2ZSJTbBTC3pM6c9OomQ3xFkmS3IB03cMmvzenvKp8aDAYTElKTCrKzszaxHGCDwBAk705lEFoohJjTuZ4ya0HQtWua/gZbkHNBnHznmsWTfa7AHNKuA7HKi9KbmA6TkJUIkaOHJsTkMAQRRhrmMMqjhKvNWv9eDujPp1o/kxTmrJi26LMyPAY0axRlmVYHziKlUMzlLJFjpPcgBDd881NntLtP8J5/1z0javbZXeo/tqeCAs+sw0JCFGFAEyb+eHRN9+dCjwS4Lsvvpw39oIrbgg21fYUrc7iT+fNOjSgR/cvB/bq+6EmB1MwxiozHMUY0ay8LX33sdWvsYO/vgC8zQHn3zVnYcXuxROrSo7C0PtWccasgtKamEl46jKybXgac0dRhLvotdymgGBGltYAyHjekM0OXgACSjURc3zw2KrXWOPB76D/LZ++WLTkhVc8J7ZAUuE4yLv8445UUxxRD6MpfW3WoqK98vbnn6z4atZH0GvoCPjPlKfndckvXPD1ou8WdM7rtOn68dePVJqqBnAcJ5sqN0CJxNvTd9fu/HLP8YX/zM8c/hjkjJmGNNXvAmr4N0aATNRgyBmtByIKohdxDAPRrIwhqqiqXZdYxxqjREIIkZCisNGrRuHer8bxlnqqBtII1YEoFBqZ1XcsjMNOVmZvHAGinMAHALBKVCXRvJmUUV5/MdYEwRRT1Wt1QhkmGpEYUB6jsJEtL2CNEsoTFqKHC4LAyYpCJEBYlUTRqxEiUaJZ9FIFq5QaHhhGOoyMEWTzYeJFyQ2AVVX2ZTJAVOdnhIeFdDSekwGLXk0NpujjyKbKsjGajBA1JwYZ06c+UeTCN96Hw9FmPJFqR4yaY+vRaXEs8YwSzcpLCSeJ7M3dMXviUW/pX9D/nmUvJ+UOflPx1fTGRgclnF4jKquKgxestX/t3nXv+Duvf65eboKv35u59vpx464CsDS8PONNdqToKHz93uec7K/tyXN6K5gR1c7b0vZW7/th6d75t11MiAK9J06lvGir3vXDK5kjHtsxSEzI2M7ibrSs7dSAKEnx00rrQ6+L36ZoTRehGdmmNv1feBoPEOYUSjRLxwufR8iSDcWr//dKx0uemGVLaQ/eY79D9eZ3j3GSo9SU4Q5TnPWWmmBxlG7cvuXpr76aCaMuvRzWffVjr8tGXfhofrvkI88/9HjG7B9/GLpr37YpgtVeQakuAQ6gi49ovpreaX3v6N755p8WVm/5Lxydfw1DwDAWrHVAVbsOMumLEiNO4TAfwBwn8xynVFZX99u998jE/UfKLjhSUjkUc6IXc3yQ4ziZ5/XxbGAM45DRB9b0hcSwIsvOdZu2vdLk82VynB40WIjOagReg5EXGhFmDDOmWUrLqvrvO1A8iTAdODTLJg4DSBY+QDU5KSgHUzSVSIqi2gkhEuawZtLBBcleyQuS+0RZVX+f3+/CSC/FCOMDh4+VD8eIYQ4zXFpR01dWiIg5Pshzgg8hAIvNXilJut8ixno6TENcDcqXldf033vg2I0UBB/PCz5ghvQaY5hQhjleaqyo9RZu3XVwir7oDRVpo2XI8aIXo3BA0yXpdPlyjucDGHMKQgAcZ1LMTVEUc7dElFIDA4qQxGOxz52hNSFYnMXBxuNjtswYelRuKIbzpmy+KSl38Juav667GQwiFydlDIuC6EVUcQwdNPzF5d//en+WKxNuuOO6kZ98PXtXeXXpqOr6WnjjiRfGUNWbw2HDfYlqVs6SWOIt3zbl0KJHLiZaADqPvAvSOgyctnv+s5k9r/typujI/Etn2uL4zmhGFGu1FNcvDD5dKrMZDOLawceLUqcs7LZ6OMRGKxNpjWJa6aPNPa77unvV4Y3QcGLbHe0vfKiUtyRAw54voPHggt84S8ohoAZ2EEJrKQ9I9G47cGCyPdkJM195859Ou+jxeRo7aRqidXW1PRs9XggGfJkG5sCF2YmIIo4PaL6aPkmFl99aeOfql93H18GBL0ZVqN7yobwlqQgokUKpKIq4Rgigqs7dZdZ3Kz59Y8b3c4rL6sYKor0SgA8QDUDTiCjwAKKo152CZKnnRVu1rDIOsKXh+1/Xfbdy4+5nEp2JJYoiOwWRDwii6OFFwaepmlWQ7JWU8QFBtFUTolkEXl/wbq+S+PL0r1dv2rb/xXc+X9hImT5Uoy9iTvlh8epvvT7ZabEmlqgEUdEiuUVeBy45XmoURMm9eMWGb32y5thz5OQtTQHVrmo6Uq8oiuPzecvmY44PcJzg23fkxG1NTb5MXuBkVdUsguQoW7Vxx2v7j54cK1ocZYRhDQOAyHMKx2HNGyDSazO+Xrt5+95npn22oJZSrBGNSBxmWOABRMlaSxmiM2Yv/rOusak7x0tuVWNYlAQfzyEqiNZahASfICWUI8zJAq8vaFHAmkYozxgf5EVrrSBKbsqwJki2akHSZflVjfKCZK1VNQBBEHw8p+tmhDgpETM3jFEeqB4M3CVr39r8waCfOYsTzntwwzB7SqfFWqCuO+JErwnoUUIkomlWavqJGIpWsr+2Z9+u3Wct/3L+P7t06Qb3Pv1I7l3PP7b60VvuuTYvO2sT0QzNUKpZMW+tVQP1XQ/+dM/bAXcFtOt6EeQP/+cju76558lOFz0Lrq5j7tKtDDnNXC/h6cjohdwc7wA102loK5U5zCiO49zUnKNLnA9gZ5CasFO6HQgx0CXBqxw5g+DgoscvyOp77Z+21KzOTeU7QK7alm119cGis+NSSgLpBrGEAWOYE0VvRVX5eSc97oIptz5wbVNjdX9JlNy8aKn3eD0dLhk2dEe/3j2/1AL+TA5zMkO6c48uAY8JYEyo7MmTnO1Xpfa8dmvNnvnXnlw37VZH+6GSNa3wB6oFk/VTNVWoAVFNs2Zn5/2e5JQ0q82aP+nKiy56+OX3mUXkHYeOnbz2i29/ndkpP2f198s2/rjot00v1TY0jSCEWmZ8+dMaV2pi2Y9/bLoryWEDi0Wq/+DzhYsOHzt5b2ZG+uZ/vzvrAIe4xN/Wbvts2ZrNr27esf+lZX9sfNSZmFCVnZW1vt7j7/jXnsN3PHj7NQN/Wr7hEYfNYp09/9cFf27f/5gzKbnopXdmP5rTLj2tzu3r9tX8ZUv8/kBOWbW775cLfv9p54FjTzoS7MeeefPj5zJTHAUIY5aR7tr68/LNcxb9tu6dvBzXnweOllwzaki//2De0ni0pGxCUNGSP5u76PeVm3Y9mphgD8z8/rcXjhWXTszPzdo244sFu1Zt2PZkYecOi52JzmMeXzBnx55D9/zz5qsGL1q+/uHEBDv++qfV8w8ePTHJnuA48p+P5+1UFa1g8YrNPUed12Pl3sPFd8z+dvFMRdWyG73BzPc/W7DWZpPQNz8tX7Fy/fanN23b/8Tva/56rHth5+9/X7vzwwXL1n3aITfzzzk//L755+WbnmsKyH2skrX0telfba+qaxwripbG2Qt+37Bj39EHunTuMFsU+aDp84AQIECIMUoFhDDhJUdZ5faZh3Z/NXGCq9dE6H3z99kcL7mp2pQNWGwyeSc8zym8JfEEJ9pqOEQFTVMT9FIOEMZYU4JNOZmZ2RuHnzfIt27X9gs//Pe79/co6DJP8TcWcJzgB6ACwlhDiHGHf7xjV+OxtZCY2wP6Tvrvkwd/fv5d3tkFOl/+NgoFAxTJ+ws7OCGEIgWbzn4NtrKe8WlrH5zGz6GtTlAIa4xoFmfusH/njX61eP+PT41J7DTm5dTu44DKdVC1/pmnFU/JxViwV5iEIowRJUFP3mUjL7m3W25H2HNw170Jye1XchzWNCWQlpmWur9HQcGPqt/vwliv7xFCFDEAQomIGOWRToAKENmTJ9gztvW8Y3mfpMJLYc/Mkc9U/vXJCV5KPIE4PkCpZgWk17s6OYVhWWVOxAm0pLzqYkEQYOjAXq9SqvKcJMD67Qdfa/T4c++66apx+w4XXVBVXTOAEBkwxtrgvj32D+zbfdb8Jeumvv7sAykOh6Ns7sLfl2ekp8HFFwx+pLymIe2qS8+/nzEKYy8aPnXd1oNvABJ8PEaB46Xl8M7/5hy77vJRU5eu3vT4jdeMnTSgT7eZG/7a88r111xafeHwQY9+OOfnlwsLcjftOVx8y479Rx8YObT/jHaZaZuPHC+fOO6S4TDu4hF3bNl1aFJFdd3gtNTEvbWNTbBjf/GDNpsViCY7ESLSrn1HbjtaUjHBnuCE68Zfcv/6bXtfGzWg+967bpwwft7ilT/feM0lk0YNG/Dhwt/+XAKIDwo85yutroNpH809esOEi15Ztmbz0yKPwd0UzP5rz5HHEhPscPlFQ285r1dHkCTJvXHbvuv/8/Jj6K99xTeu3LR7ap+eXbamp6XulqyS2q93t4XZ2dk78vPzi7bsOvhUakrCfo+3CVZt/Ou9ek+T495brhpz8FjphI++WbJ80oRLnr/z+qu6ffbd0tk8AqisbnCcKK8azQu6zL/JN6BEtXOCpQELlvpjyx5lB7+/q7DTZW9Aj0lzOaCalWrBFIQFnz5Rq9oFq7XWJ6v2X1Ytm7V41W9zahrd+aItsYRSIoX4CjwfIKriSE1K3T/33c8f7Nu15yeKv74rxws+AMojAMCCtbbo10eO1h/+FeypudD3H/99v+zPWW/76uug2zVfSLpyMqe05LqETndtxc6Xt8JHiGUY8afLZDqdnzc78BTvtDGnUKLaswbe3TFQvYcdWPSvl7tPfP8RtalielPpFqhe9+TX7S76eCQSbNW6nyMnU8qwKDDuubvvveq/c2f99MHsz6YXduwED99yWx9NUxyUMhx2EjK0CgFR0WqtVQO+dsY5EMCCj6jBFISxWjhxZoqtXe/6Az/cm1t3ZD3rMvF/ebyYWKLJjZ30UWr9vDHmNIyRSjWZz8pIoU1eT/tfVm68Nje7HTDGsNNuOZnksBchDJCZ7tyanph49x/rt/3XlZG+0261VvYozN8/54dl2+oaPfldOmb/1uD2FGLQrDaJB4tFbEhLdhYlOhJLrFapDgBA1Yi9S8dsePWZyYkAorfoeMmVP//x53w5KMOFw/q9snLj7hc37zr4TJ+ueVBZXjNw5OB+Lx49UTEhKdFR5PZ68u02S6WsqrBy0/a301IcvoNHi68/WFQ6IDnZAYLA+3QZNYaBBpMFgaOSJLgzM9J22O22SskiuW02a/XydVs+KszPXvHjsvXzgwqBUYN7vw+MiLIsJ+XnZsKrj92eCEj0lpysvuTg0RNDhw3oPsuRYCv1NvlzMSaSrMqQnZ64QcQUvvxuyR5nUlIgPSlhd7YraT0lKu9IsJUlOxOO8IIQZIzgE+UVo4+fqHAJAgfAGKQk2b2JCdYSzCHoUZCzbdnara/5g4qrT9cO+w8fO9F9QO/C3zrmuFbrng2IAtXBSsGSVCR7Skcd+eHm1e6SLdDj1gVL07tdczmR67oxhqjpVUEJEQWLrXrH3t3//PS7r98oKi+D5SuWQkZa5qQZb7zz27Vjxl+jBtz5GHGyYbIq5GZkbm3fDmtqsL4Lx+llDKNU4K2p+0tXPUNqd38Hoi0Nul/9zkp/5Z7JtXuXQe+7NwxBmFMoJWJL3mhtJSHFqPhEzxW1gcIcyTVqtcsQW7/EdhOa7TyYVm2tuMqcgqgar9s/7wo1IdEJecPvmXZixYuPBxuKwZ57AWRe8G4fMGzFAPEB3WRTagwqVPjk+2/+nHDBRffnZbXbTFTFYeIT5kXBHCdX1tT0WbdjxwPXXXHdhSRY05sSImHEycyoMREjEm9P21t3dOX0vd/eeptkdUKPG7590pE96B1N9rSnDIDnBZ/XH0xRFNVukzi5tr6xc25Wu80Hiysu9QdlV6fczCVBRU1KTrSX1jfUd6WUiEeLqy4e0Lf7B7IiJ0mSpd5us1Wv3LDtvfwc17K8LNfmqnp3QUaKo7i8prZnUqKjNBDQrHa7rdoXCLjSk51FqkakqrrGnpmp9mLGACTJWrt26/7nHAm20n49Cv93vKzi0kaPp1O3Du2WrN+678nO+bmLHA5bKY8ZVhTVbrFYGhq9/qzq2vp+WZlpGxMTEsqPFJdeCYCgQ267333+QKYrOaEEgEg19e58QbJVM4aw3SrVept8mQ5HQvnOfYfvGdy78JON2/Y9bLHa6wf17TJDUwJphCJaXddYkJnmLGKAqCha6jfvOPCoJIqNnTq0W+LxePIy0hJLTlY1FLbPTN1f2+jN/Wv3sftGDO77PGMEE1VOEniApoDisFrslZQhTBnlJQG0Y8dPXhDUILmgQ9aioKwkJTus1dV19V3aZ2Vs37iz6D6rJNb2695h7qbt+x4WJau3T9f82cA0KyOaFXN8gBMTyusP/fz9kYW3XSs686DwH1/fZk/vOk/z13cFbBC/kDkrwsn1Xr/rkdee2fbWEy9dkpuVt+LHpd8vv2nKfRczDLBh/tIn+/Xo/ZkqN2VxGGuGngHPGBUw4mR9FEK18zbXzsqt7/tLV71oBSRCweWvl4r25CNHv394dOHty++ypPeayYhmgTPhG0R07kL/PsU7oplNuA2b81kTk1pqRZ6ZgaweQDTZnb931qijGd0uBFfX0QtOrnnzWsVTBgmdrgDXiLc6UjWYbEpvUyOFQ2JSEWjeXE1VHCiCFAIAQAiRRGvCyaMlx8cMvGbs55PGXg0f/fuVQkRkpz6lxylmqmei0HKgpvfhRY8srT/0K+SPmUpzRzwqAWNYk725mBN8HOZkQojEcYhqhPK8aK0120wIY40Q1c4hrOrwreSmWjAFIZ25RinDvGCtA5CdRNWsHMcHNKLaeY4P6O9paPRhrOmUZwDM8wHNAAKBMax/HsOaEkzhRZ1AQ5RgMifaKwFUOyNEYtRgyzHGYQ6rgPgAMCJRQiTMix4AxjFNsyAOa5qmp8Q8p3dxMOJkQonEcZxsdArcmuzL5CX9PFU5mGLqVXIcJ2uafpx6O1j/HaopDowANEIkXhB8qqpZeQ6riLPWMRJMDnE+KBV0jkRYRIVRKmBBn5JkRLPoytKqnec5RVWJKEiOMgCG1aA3R7BYGgD4AFECaYyqdk5yFlPNl1n6+7Mnyzf8FzKH3QN5Y97JNktEzOnThyZJTrdcSzk4b/F3qz5a+O2INbN+Rt7GE6MdSTlrf13965xx1119/eTJ98Hnb0yPaimanBi95anaeWvq/pqdMw+XrXwuj1GA9qOfhKT2Az/Y/+VND7cfP3NOUuHlt5rko1Nyg8gF26bM+qxGHuMGkVMCQuRBnrUjtHnB4hGUYgkRhj9kJGkp2FB05f6vx/zcYfhdkJjRcWXJH6+N1vy1kNTjFnANfSmDyJ72ehtRzwQoIZLeEjN77ubNpjzmRa9fY3j0nZP2/7VpA9x27c2Q60qFx+958IIkR1KRziKMcPclmhUJkhsL9oryrZ+WHP7lCbsjZwR0v+bjSba0Lt+rQU97HbTSUz9dCNYYtIzIjPS/dbazAUqFON3UoMxGWuexU5kjGEDXXKDAMA5Zj+njyAgQxWbLzQimNFIHkWHN9LsMS9ibNNvo7M/kF0Q6E0dKyennYGaNkah1mMQVSUSK7CJhhCiN8GA0g12kQW/4+IzJU3PaFqLtBXW0H2vUmAQNMSEpkThecnOirdpXtuHfJT9NflH2VEP7CR+tTu0x6SIiN3ZixuAcM/wckNGN0IhmlewpB+f89O3GO564f8DGBctePq/vgPfdDbU9ncnZG256fDIrqaiC9d/8ZFUDjZ311qlJGgMAqll5a+r+un1zt5Quf7of1YKQPfxhcPWa8MiR2ROnpwx94XBa/8ldKFHtGAuBcObaernQlqKipd+JzdJDvKLI8QLjeHC8+QMzCFBK+bOZnDJrmLjkpJhgE/KHBAaA9XkHS3KnxZ2v/vbJojX/g6CvoSBr2P0nGWeDhn3fQM1f06o4S1JR5NQa5kzSjCmOiTVCGWbAOMQheueTD+3/64+V8NpTz8GX736Oxl50+ds3P/3o6qqG+q6Y023oQg8o5gOMqHYSaCjMPu/e7IH3b3pcVZpg03u95pdueC/IibZqXnKUAdWs5sXFGGucCV6aXHaDohwmG+my4+bQFDKDhCFNjkAHPs2xbGSKgZqBJgI34rBOyzZBVn1BYg0jrKHQl8HdQGFdR7MNx3FYwxhRjHQ1ZXPGAhnekuGRWH3BmlPRke+tBxtE8SlloX4d9PM02JEGY1Q/9khfwggCl8Ej0M9HPy6d5GSeXzhwYWxeV4YRUEGwJRcBBqhY9TQ7+sWIF63p3aHHQ7suSO3xj0s0f01v3eCEU4DpLEVBlNy8KLl15iZWgar283r1fx8pDG5/8N6XK6pqejuTszcAAFw4eERR786FAMAHKTUyT/PYKZE4a+r+xsM/LK1Y+0I/YCq0G3gbZPS+6sETC26bntz/QdCDgWZBnBAw1Hloi4Ahi1Z0ag3MZ6exNkMkw8jXGr9zStsxsgXRWlvDiDTsVJEhhqGF1xo7BjN/B8VhMSKMVUo0i8WZu9aS2i3/4E+PjszoMfZ4Qma3DPeJndBU9icAUZ9OzL/4CaoG0owHkzGEKDKEVhgwLIiWRs6StvehF56qm/3pF9CxZ3e478Zb5qlqMCUt1bVr3c7tN18x6sJPLTxijDFehx6R4a6IGCCsEcWba0lstyV70O3vcJaEx47+9jxfd+jX5xOz+nmsKR2XAjCOUZ0yi/SDYIAAIYSJ/ndogSOGolRuQ3+jCAOAKFJK6ILERZ2N2GBca0bEsIQa5UG3U9e/jH+ziO91fUJjBzZ/btjOM0YFhAAxoIKebOkit0bOwEUEYuM+IhZ1Pqe2mc000DDZObVMNH6FRRLuEApnDSjic5B5tRiRON5az4v2yqbi3z8pmX/lt4ET6yD7ik92ZI5+PQdzfJDI3vaGMjJjjHGMajbBZq8sOn58THV9Y6f0FNcuyjQb1TSry5W7ljD60g9fzYOFG3+/o0dhocvj8+YtWv7rLY/eMfmuFGdCBeiZhX6PgVh4a+p+b9GPiyvXPjuGqUFw9b0J2g2+54aTP93+hbXDVZA+/Fmkl5G8bHgqGAlxnHViZg4trB9zzcWsv0iMgTUTFFBrDQxEzRkBABoPQPxbBirarNAUpjdX7vp2XfHyx0f0v/691XLDsQtK1nwIVAlAxtDHIXPI44laoL6LzurS01BGKY8F0bvv6JGJ78z+/I05334FI4ZdAN+8+8mYSQ/d+Vv/Hr3h1cee70U1X2ZaclKRGvBlIszJEGFRjyIXJtNpvbwt9UBT1f6bDy6Z8nHD0dWQN3wK5F/4XC/BlraXKL5MPSXVy4foLlCEuGiYhBGaqkQRunkhujJrDiWOuS/G7+kzF/+3fyglItUCaVF6iaakOQspYWCTjQkR5rpmORWeANXLifBYsjElGWGxFq6kNCvCgo8TbNWK9+TwipX/Wt+4ey44e14PWRdPvUh05KzVAnXdTWYqMmY/9AEoyb3r4MHrb3vhyWmfvvjGi+f16TdDCfgydds6RHnBUv/BnJmlM2Z97AhSFS4ccj48dee9j/To0nWeGgykYlMImGpWbE0+3HR04ZKajS+P1uQmcHabBBmD7x9Xt/i2JSh1CKSMehvpMwoRhrItzBK0uHZMXct4Eobnio8QwhDOFYjRFj51ZL3cYh2EACGglKp2jAVf+fYvDpSufbFr/xtnLPKd3DWhaOX/AIMGGUMehXZDn0gjQU9edLsTwK9S4YX/Tf9zzs/z4MiSTUNSU1L3f/vT/D/Gjb7szkS76KGK32WOrIZvEqK8wAdURU4ChIiZlutUVCJxoq0acYKvcvd3q44sfaaQahQ6jXm1MmfQXZ0RFnya7M1hjGGM+aCeEZg1ccvwsWmKgppb+M0+NJxMVL+r7siKDxkLZSoRD5E5i6LTaREwjkX0qHWthQiGXNSixBrCWGWUCiELcnNWgxLJnt7ta1t697mmo7de/xufz4y5AnbqcJF5zgwxrMvohxWvUUgNOYw56LdFT/URYI2XEso1pSmrdtv/TlZteANEezZkX/ruLEenS//JVF8mVQNpYAw26QNrlOelxBKft6HQ6/dlipKj9LN5X+zPzcjYcePV112oBJqyzIWOAICTnMWq0pQVDAbSHIkphwBUuxoIpOpgoN7l4iwpB5uOzv+jdvPrI6nsg8QuEyBt4P0TG3+7dyF29gbnqPcQM2djIp/uZtZaa4s7tvY/FxOQ56TLcFZRyQAYT8k+TJSzOW0FqlkxJ/hKNryrHF87VRh25yeLPCe2TChe+zkwqoJrwD3QftSLGURpyjKMXggAAMcLPiSmHvhywZd7Kiorek6568Hcuob6rk4rH7BJfEAf2sFqpIgGIIDSiqoB+fmdFgNV7ZosO82BITNbYAAgWJOKlEBDQfGa/6w/sX4G2NO7QufL3lzg6jb+H+aEoT4T31p7KRzAojOIOL8XZUdnAmycrAYaOxWvmbYVaAAY4gAZMCKj1PTBDC1IZDycjBlj22ZdE6KbMzNAhciklBp+XBjp2SzmADQFUgvGzkvqdNkdVPW7Qt6bEaKskSx2FAcJi8xKQ2ClCexGBANdihxrvJhQzhjl6/Z9s7FsxbODQGmEzPOfhfSBD+Ri3tJAgg0FCJmDbGHAkRMsDdv27L3jmWmvvPHyo8+/Mrz/0Jf+3Lrifz//sfr+N/71b0kNuPMRDuM1GiGSwPEBzGFVVfXODjYCCwKGOUvykaYjc7Y17Jjem2pBcBRMhOReN9/QtPqBb5GjNyQMfw8xw0MSGAKEkdYSDbnFztzZtBEjdU3asG5PKyCgCNARneuWSJyTOzVlIiLCfPDgb6+wk5s/gJH3zZrfdHLPpKMr/wtKsBEy+t0BnS5+syPVAqmUEAlxfAAYAGFEkuxJRYtW/Pb5tI/+d2V+p44w/dnnL0qQRA+jJuilLzaiEUlKSCr6YNanx3cd2G9948lnx6Q7HaVUU+2xT7QepEQvJzlKm2oO3HRs1ZvTK3YtgNQOI6DTJf/+ILnj6EdC47qM8oD0AZ1Tzz08oRhNPDEGdULBIjIghK+Picj/PykZGOWp4ndBhLLWqcI44dkCdsoDFeEyFfpezxh0cI1ICHEyJyaUM2C44dDP35eve2VioGoXuAbcB+2GP3WB6MjeQOTGToxoVgiJyhi6kpRhThB8+48emXjv8/+avmHdcujcrx/MeO712WOGDfv3E/9569i/H/5XR6uIVWr4f8SO4oRLaL0rhAVbtXf/xyebDsy0M8CQ2O1GcBRcdW3T6ocW4JT+YBv0plEmRI5yt21qsa2dPQTNCBC1dZ01E0zOiUDKOWlPRtIsWwo2lIiI44NHVr7FSje8DcPu+OQ3uaF4zL5fp4IaaISM3tdBweXv9QPEB5gmJwHmZNCdiK1SQsb2XXu2TWmXnrrflZpyUFOVRABEkCHBZgqtclJC+ZUPT674deF8eOjuh+GFhx4Zm5Jor6RE5ylEQ7tUAKbaOcFWjQRbtbtsy9PHVr05pfbgckjMOx86jX5mdlrh2NsBAHSMwXxQTH0/U4k4IgMx0uzQg4SaSxv09NzEG/SRYcMQhIUBORYC+hAxNQqYkUEZc3Sc+T0YykzRs2nh16HYpxH0Nm9o+AfChLTYnf/U4BCWPY+uqymvzwLoGAGjRGw4vGhh2bo3xvkrtkNaj6sh6/znH7S5+v2PKu58pgVSAZtaDliljAqMUl6nEet/ZEVxIN7SMHPBt389+c7LKUFPPUx95k0IqApcfdG4f/bu2u0bNejNwfHMboyxeYRFL2BEG7e+WuEvWghYtEBiz9uoPW/MZN+aR2ZxGReCtf/zEWVC5OJtPiCcIVexVVLgaWfzDFpXTPo76pUWlZ7b8HmM6qO5R1f/hx1d8Qqcf+fHW4ncULD351eTVH8tpBZcDoXjP7xIsCUd1YKePIT5ACAASqgg2uyVoMpOTdNBQtMYFTEAjah2yZF8ZPqXnx+d8tQU+z2PPA4znn4tRfHV9BYNFymIwBPMBQSGcAkwInGSvRLxlvqG4+tfO7ryrTsajq6BlLyB0P78p39L63rldZiX3ESTnZTITv0aGOItkd0H1hwWHJ0hRD+wsd4SiOrprWFcGqEjEYJ5UDg9RzH7hHlNWAwWEBkQzPq/7T3yMDcjJDwS+X8GdwHz1jrMCT5N8bSv3fv98oo/3y+U6w5CcpfxkD386acTsge8zzS/iyq+TH3YDWu6JZreYhasKQcBsEaCtT0BdLwDGdeDk5KPHCo+NOmhV5/+dvmvP0NKbnv4/PXpi6++9IpJir+xM8dxcsjwNVSWqXZOcJRSzZdZs/ap/f7jS0FISIPUQQ8XWdO7z/Gvf/xlLvdaaun9OGd6ibYFj0NxA+f/Uekeb2YiHjHp7/zQFj+jtcwgUhkFABgjIsZ8sHjTJycO/vJE7tCb3ymVJHvlrh+fH+StKQFHbl/oec3MRxJcXearvvouIUNOSiQDaFIjH05KNKtoTSjftX/frUPHjXs5o10mbF2ydExqYmKJRhRH/CaQqQika/QzneYo6Uw9RyniOMVdtm1K6ab/PVx94BeQnHnQfsi9qqvX9aMkR9YmM2ugTLMi4GTA4Zo5fmkRWXuHCUaRizyUFaCIhcgiWpuRfWcWJvzEBqCQ1BjoCz+c4ccYJUceD0QEkFivzJjvw7um3h41swEAgEBD0ZU1u778uWr756D66sHV+wbIGvLQo7aMvh8yLZhCTMUkk9eAsUoIFUSBD4Bgq/5t3dppS1b+PvnNxx4fZBF1RqJ5rwkhkmS1VQPwgQ+/m334occfcd163c0w670PE2S/O58L6SGam49q5y3Jh+XGoiur/nh4frBiM4jJ7SFz1Iu/Sdakoqb1T94vdr23VOp6T/tTy4QzK5Xbig/E60KcCVj5/+uSIYow0cyJmA8xNTKF8t3frdo9b/IFfa96DlJyeyzY8f1T19afOASO9BzoftWH81MKL7lX9dV1R4YxZ/ih1FNByqjA81IjE+yV5992df3GP1bB0rnzFl124agng96mLF4wPCYjUuxQGs10H0AwzWnDTD0BGOU5MaEcC5b6pppDk05u++K96j3zgWkypBRMgKwBt32Y1OH8ZzEnuRmjPFH9rrAKkUH8aRFkjLfYos2bY78PuU5BOBjG6e5QE20PsQcjFzsKt03NUofFbYuGHZpYFC6glzYY8wEs2CsRIEpUX2Zj8R//rdz2xbWNx5aBxZ4K6b1vBlff22+ypBQs1DMCv4sBoijk/2lkLRwfwGLykfLKoxM+X/D9TzarHbx+PwzvP+CzS4eNelwxSoEQjZ1SAWFEBEvqgT+3b/h3o7u+65jzL3yUaPr8S6gco0TirWl7vaWr3iv/7eEpqrsIbK4ukHPJ1M+QXNPb/+e/B9sGvb5C6PiPS2LLhJae39aAxbNaQnFUytoaOKICQmuLOvbnLXEVWotIbQkg+o7beovF7D7UHl313pZZV0/pfuEt0GHAVTN2/fjSg5UHNoBoT4CCy95ozDnvrs5a0JPHmDHMZNSvlFKB50XvtoMHbnx2+rRnVqxeCs8/+RK8eu8TiX5PVX9JFHyndlHD9m6mvDg7pQNg/M2owBjlOcFWjcWEcqWpum/1wV++Lf/ryyRv+U6wpXSEzD7XQ3rPa+9NyOg1EwBrjFGeaoE0QxzUMCOJHCiLFyWis4XmA0Q0HyLaMTrsaYGiFnp4gUdlBCgS+wmDgjomo78+lAno7DsOcXxAzwQQZVS1+yp33ld3YP7bNXu/A9lbCY7sIZDZf/Lu1MIxkzlr8hGq+DKZFkhjhuoUGCVQqHTDiAYVyn++4Lv1r77zlv2h+x6Glx58Gvn9DQUcJ3oFTERNlZM4jNVQKm9kMIRoVsnuKNXLC7/L5LAAIyJgTuFEZ3Htrs+PVqx5IZ8q9ZDU4XzIuej154PFy17z7ZwFyWPnTBXajfxXKBgwwLGjzC3JD7Z554434xDzd0tyhW3JPszO02lnCOe0bmktCMUGgzgXPBJT8FTuvf3PT6+YlVnQF3pf8eQrh/+Y8eKxP+cBhzC0H3IvdB7z716IE3xEbsrSH66wCKhMGZ73669zXpv+bqc57/53xojBFz0EEEwOeuu68xwnhxeAnhWEWYSmD4Reo0aDSGGZeMaowBgROU70clJiCWNE8lbuvaNq74Lnavb9CIq3EhyZPcHV/SpILrjiQZurx1emlBclioMSxWFKyZk0ZBZpTAvhTiGDZgIGi/ARYHHuRYRnhM4dMD4vDjEKRbYFozgE0QEAMCcjTvRiTvQhAEpUv8tXueOBhiNLXqw/tAgCtYfBmpwHab2ug9SuEx+1pXefA8A4InvaM6pZEeIUQLofYijLCOEciCKMVW9TU/ay9Rtfuu+NZ0emJifBjgWrOj7+6rPHenTp7nvkjvuSQPXkaUSzIsTJYRVk/d5QQw0aG6Ako4qDFxNOUqray1a/UFLz10fAgEBm/xshZ+Qzt7g3vzvHf2wdpF+16AY+peu8eJnBmYKEbVp3bQHez6JkaXNAOL0x5rMDN9gZnZeOKchNNb03fX7lLpGXYdgt06dW7Fv69P7fPwLV54b0wlHQdfy7j9hd3b7W/PVdIeIBQ4iTOauzuOTE0QnTv/pyVruMTCitqICJF186c9R5g99Ugn4Xh7GKgArRKXJY75FBMyPdMYuSMSogrLcJkWCrJkpTlrts25Tagz/e5j62HBRPFUiJeZDU8QJI7nzZQkfWwHcFR/YmcwegRLUzqtoZ1SzhhyPa8ouFjGqiXbdis4J4XLJTuxPx+AIR56cvKr2MwnwQcaIHY17R+SZElN3HxzSd3PKUu+i3Ed7ja0H2loOUlAvOzmMgueDKmY7sgdM40V7JVL+LqrrvImCsAUMkpqOhhduvZrvWMLW1pO393zcf1Tz4+P1pw0deAiP6D4fkRAvcfu1NI0+cLL1gUO8+n2hKIDV6KCu2w8UwZ0k5FKjbf3PJb1Nme4pXAG9JgJzzHwdXj6vvrfl9ysdEQ+C6cmFnbEkqYlSzIMQr7Jwv/7MsGfTdq1ksoSWCU9yA0FbG1N+ALrbOlmyR6kl5jDmFMSJu+foOuansDxh207urtYAnb9fPb+Z7qorBnpIFhWNePdiu73UXkqA3h1LVjozdgRDNIlmsdYBFz5uf/a/EFwjAKw8+WqgZfgoowubNRKA5QfRSTXHoswzmThZ9rTA2uAIAUZRefWaAYYw5GQv2SsRbazXZnd9Uueve+qN/3O0u/gPkhmLgeQHs6V3AkTMYErKHLrak9/5MSMjaiAVrg/kQACVYDxJEAmYOaZlYR2RgCLcp4wGD0cHZLC3MlqjxfibGgfkAwoIPMA5Ns1LV59K8pRcEa3be5yvbMNJ/cgME6oqAMgRiSjdI7HgJODte9LYtvftcLDlKQZWTiKq3Y5HZMTADwSm4Ruy/TV9Rgw+BsDbsH1ft2b11OxRt3nJHXoeeXwZlT/tRN15d8uOMz8e2c6Xt1VTFgRGiZjAJaR9ygg+LCSfrDsz/4+SaF0YEaovAmtYROo59d6HV5iyu+GXy41LOGEi75EMOAVDd3AVTymik43ab0/bTVTD/v9lYUXRAOKPW4VlQns/oxEOMxohmVkQpYfLjEcLa0XXvBYuWvyL1ueIxSO88aNbeX6bdcXLvCsAYIG/w3dD5khdH8pbEEi3oztdTU53IghEAb08qAqC85vfkAYvdTcMYgb+u6EprcvuVQkLGdhpoKCBEs4bBy1N7z+EWYwSopz/QAjCGEeYDWLTWYt5WzYjikN2lF/iqdt7vO7lxsK/yLyDeUgDEwJLgAntaD7Ck9wEptft8LrHjEs7ebjMSHGWIE+RIEQ3GACNGDdBT/xxzZ4+qLMxd2CxLEFYBcSbjL/R+AABMk+1UrutOfOVD1cajE9TaPSOD1TtBqT8EJFALDIvAJ3UGKfM8sGWP+M2a0ecT0ZG1CRAng+Z3ES2YomMkBqofyUpEJvehpaCgdxkg0rnL7ixes2njyxdccdnDV0wcD+8///b4L76f+7Mv2AQvP/DoIIfd0sAMwdQQ5kKIxFuTD2tyY+cTq/+9p3bXLECgQFKn0dDh0jcfVMo2vly/5o20pBH/LnL0uqtzGDhGVBcmZXBOAMIWsIC4i7st3ihtaX1GvbcRENq6MJujVbIzvCBxUxaIGfxopl5qMQIyhhlQHmM+WHt05fSd397ycHa3odBt7KOvlG6d/+KhlZ+B4gtASn5/6DL2rY+TO454Xgs0dtZdfHTzEWKMfnPYSFPjpMmI45TGsm1Tag7/McmW2rk+s/vlt4iJGdtpsCmLqsEUwGGxj6iH+RQuQxzCEaUCwljFnORGgrUWYZ1opfqq+gcbDl+r1O2epNbtB+I9DixYA4iqwIl2QFIKIFs74O25wDtyfZyj3Wbe5tqBBEcZ4u2ViLPWAhZ8CPEBwCZxxxxK0klWQDUL1YIpTPO7mOrNJbI7nwSq+hN/VVfqOwnEexK0plKggQYATQHGSYAt6YATO4KU3guk9L6zxJSCH3lbxjbECT5GVTvTAmksCgcJp/9h3MFsc+oBAYVIVBGtTGTa3kcCpjqmQijlRXvq/uun3CF/N3cO3HbnvXDrhGs+HD38wkeZ4s0llIgI6R0KamQFnOgo9RxfPa109UsPeko3gGBPhtwRj4Kr93XX1q9+dYGvdCtkXDn3cSlz4Lu6ypHptxGdpoPu6EX/9iy6hWf/dGcdmu0ynOnBR76uzYMZCFFdQr2Z321lpuH0DlCnOstNlQO3f33rVs13As67cepCze/O3/PLm/0aThwEyZ4AeSMehrwRDw3iBGudkS3IkYBZOAhELh6dBMOL9gpV9uRV7Pt5QX3xn/aE9K6Q3WfiXba0TouZ6ncRxe8Ksf1i6L2xxCNkeEpGA4Z6p8IQSlERJ/gQZ2lAnNTIgHGMBFJZsL6r1lQ2Ums6MZp4T/TWfCeB+MuByY0AoAHiCGCMgQIHDHhAmAOEOH0eIXQ0DIBSoJoKTFOAaQoAUcLtBF4CTkwALKYBsmYC72gPvCNvJW/PXc0ltNuMpaQixFlrATHMNMXBSDAFqGoPcUxwjBNVBPeExXvYQzx5A6jlLPXAW+tAru+iD1npOgYmOGh6dSBeavzv118cTrIlFd1+7aQLEYeI4vfmGqrbpsGMwFmcxVqwsVPl5vd2Vf/1Kaj+BkjI7QcdLnltlkWy1lYte+RJ3lEIaWNn5mLRURZX8qw5+m/cstGQ8zvLtmPshsmgeXnDKDv5eHy3OGsREUJ5hOCcdg1iByrinnwM5yDMVot/EqYdOwoTzKP1GuMNTSEARvQOBADAwd9fZaWbPoAeYx6ArJ6jpx5Z+fHTxX8uAE1WISV/EHS++IX5aYUXPkrkpiyiKYmmS1G0W64J1hltOUYkzPEBzpp8RPFW9z25a+GSmmMbcEJKLmT3vup9Z3b/DwBzshZ05zOiWZGRNaBYS+1Q1hChmhQROcLAn6lzAKBPYmINkODTA4Xo1XdQRBkjIqNKItOCyUwLpAGVnVTzu/SdWk5iVHYCU+2mRyICrOlio4IPkODDnNSIeFs14qx1mLfWIjHhJOIkN0J8gCGsIdA9DoCGAE6ruXj109Ht5sJ8DXOHjwyKRmsydvJVd5PiERZ8yPBqpO4DN2pV694Aiijffvy1ICSUh9q9poALIEooEWXCcIIj5RAJNHYiDIAzHZQMnwQsJJS7jy37onzd67c1nfwTOMkB6X1vguxhj0z0H1i4sHbje5A64sVqR9/7Mwx8hoczNF89V5lCi5IEbSQ3tUl5qbmAECmr9LddgHM1ct3MOHUsgowwp9Qf3/jS9nl3v5yU4YL+E5770FN58Pp9S99NqT9RDKKNh/ZD7oVOFz42VrSn7lcDjZ31m4HVqLQ/NMeva//rDxvl9cDgLNYC7vzqQ8s/rjn0R3eGOHAVXrQjvfOopwRH+m6mBlKJ4nfpvgG6M3LUZCyK0xE4Ja0wVZBiyowQgcgcdcYaYE5GmA/qDte6HL1Re5MQt8CUSTOyHmT04hkzZceJBEyzMkZEoGa2EtmuDD9OoWAV6lDoztWRnISohztChk0XeMGaHogs9Uyp6aNV/vmcVrF+NDAKfPboJZxryOt60CMSgK5PiSIARvOYNI2IZrnHjODCSUlFivvYuOot7//UsPdr0IJusGYNgJwLXlhgT85bUf3H0x+rnnpwXT7zLjG910y9i8Np5qTimXTfWiIn/V0Dgq2+d+R1N3YaE7tAhBA+UlMvinwUJ/VBZwkgtvQep/v+KJaF1xqF0+AraGogdffCR2prDvwCfa6YApkFg94/tGrmlGOb54EWIJCc2wU6XfjUwcyeEyYCME6Tm7IMBFyNCDBcPPqgiUPwlqSjwIhUX7Ll6Yr9SyYHGk9CYkY3cHW56P2krN6fgmCtY4ovk6jBZGCM0xewXiqYnojRgJ85+RhJHoKw4Agz6m5klhsRXAXdko6w0BBVbDAxF2TEbIHZpYjUdkR60DDnGMJByhiogjg3BEV3ZaJ4CiF1J0QRZ2lAgr0CSDCF1O+6R6tY/ThpPArIlgd8zsXv82n9ZgDiA6B5cyM0HQljkW1XhhnCWijroEREiGFdcDWQ1nBg/h81W2dkB+sPgGhPgdS+t0N6v8k3BI8t/bJxywzJ2uUGSB7+igCANUZUu6HKDOeyrdjmZ7wNuiKtkvbiBStoeUry7KnLuoJom4HF/4vZiBbBOqaDjQAA5Xt/+XbngoeuT8/Og/5XPfuZv6F01L7l0wvrivcAxwFkdL8c8kdO+Tip/Xn/oUowmWiBNISMDgIyd8LIlPjU2pe3JJQDb60NNp4YXX145fS64k1pVFMgOac/pBeOetHh6joPeEs9UwJpVA2k6QInWNXFSSNYiSFwNd7UXNgIN9wWNL70jgwBwBqLU4qhCNUm/bQis5SQvJpOMgrZqRsZF4TKGAEiygAcAfaFiU7GrIdhLgsIq4i31mLe0sCI7CSNhyZplRtfpvU7MOIk4FzDDuPMkf/C9qxNQGQnU32Z+vlE1PFR3YhoQ1hgDHOGNZz7yNLZNdtmjAuUbwJACBI6jIB2I56dJgq26rpV/5pKggFIHj39aSnzvP+EhqwQp50OitXS4msTCa8FHYRmuQVG0Gi1FGgBSzirgHDOFnNzSsxn+ZmtMx/NaG9IrHF8UA268/f8/Myx6v0/QPcL74D2/S794OSupQ8fWTcHvNVVYHHYIGfAzZA37P57bemdFtOgJ4+oigPpRq0ken7ezBrC48IGEYnHvOTmJEcpEM3qrtgzuerg8qc9VQeA50VwZvWC1I7DpzrSu32DLAkngap2pgbSiKY4IPSeRsciNHuA4oh0IqqrGRkApVHHI8AqM0DS2NLKBDLDwcakHOv0YxTeyblIYNWchtSDQHjkGiLYjqEJR0Z5hrCGOMGHeGstQnyAqk3ZWuPB69XKTc+Q2l2AGAM+tRdwWSNf4VJ6zQTEKaB6c4AqiQz0QTT90wx6cZhXQWJSNAELCScRL7l9FVufrN36v+cajywGpvnAltkLXIPurXZ2vPh+7+6vFvj2fQ8Jvf9JHQMf17sZZ+iVcC6ezdZeSxnjEQA97fc5zbL87DKEM7WfbuMkVyQy2ywrqw1BJYKqGp3+Mcqbaka1RWvf2rlwytMCJ0P/CU/ttiWm7zq8dtYtJ3YuBtUjgz3NBTnn3QW5g265wZKUtZHITdlUk53IsI6PrJUB6QFB322NB5YxzhTY4ARbNZJs1VT2uzyV+2+uL177pK9qDzBKwZKcB0nZAzYlZvWaKSXmrEW8tRaoatfbgLLTXHwY6dz86MBglAIIEV2WTM8K9HIhFuUPXwPGqKADlOa5RIBXxq5uiLCGAoYeLAxMwBRnZZQHRAVgxntxgg84Sz3CfIAROYk2lV6g1e29Xa3bO0L1ngBACISUniBmDn2TT+0+B3G2atD8Lkb8Lv06Nr84owKb0WbmhIRyJFhrA5W77qna+vFU96EfQQs0gpScAen9bob0vrffoVTtmdyw4e0RKCEfUi/8z3ghqdPi8LGfGXD4t5QRLQ0gRZbgzQD6pxgqxQD0sWZLoY4FpRQ3J6gQr+6Pcm5uoR/aalslMo0528GPmNSsra1O3VzD2ME5PgjA8ME/3lWPrZ2Oswr7Qc+L7p6n+Ou6H177Ze+Tu1eDGgRwZLWHvCF3QG7/62+QkrI2UtnXjhDZicDQGjR3dIZIGHiM3cXM4IA1TrRVI9FWDWow2VdfdGXjiW1TPOU7stWmKuBFEeyp+ZDg6rHDlt51npiYsw6LCScR4hRGiciIkghUszBGpDCF2hR7waq+22FVBw0jyoiIgMiJCeWARC+AaidyU1YkyGdOg4bmEkyAzgQbzU4OYBVhPqiPmOvuy0z1u6i/fKjWcPB60rBvhNZYBEQOArZng5jZ/6CQ1vcj7OjwG+ItDUACqUwNpOmUbmOAKbYty+LdeiIiAODEhHLgBF+gZt9ttbu/fKNu9zxQ3I0gOZ2Q2nMiZAy4403QZGfdhnfup/5GSBr2zEJbpwnXRGYFoc0ipHqsPxtt4ha0kpK3tB5afE+jBAoxZOO0rc8laIlimYotEobiRJ6/i+LcohtUc2BIK6lUq8dKdbVkhBANuE8O37P4xfV1h5dBwZAroNPQf3zoPnlo0oE1s9Oqj24FpgE4szpAzsCbIKff9XdYU/JWUDWQZnIOdG2+UB1NYgeNohSXDYYiIKxhXmrEoq0aAGtaoKHAX3dkoq96993B2oN2JteAxGGQrEkgJuaCkNRpE5+Yuxpb221GkrMY8bZqvazQBVsYVRzM1FkIBQkI8f+BMcwJturqI8s/rjm08vq0ziMXubqOvY2qYTk0Zo52s3DJoFOVRW8oU2CqnanufOqvHES8JRdTT9Fo2lQGVK4DRhEgiwv4lK6VXErPWVxixyVYSj4CjIig+l2MyknGuYfMdcK8gggptdAKMCc6NStGfABLCScBEPVVbJtSu+urxxsP/wSyuwE4qwQp3cZD1uD73ud4wVe1+ePngmXbIbn3ZJp83hQrwnpAjZwBOV3QrtWJ3ja0+NoSYNr6Xs0FkzMiJjWbYv8Nw0v/74HF1m6GTmYCAKg/sfWJg8teedtXvRu6jLgB2vcf+3Z9yfaHD6//Rqou+guIApDoagfZ/SZBdr8bnnW4ChcAo7ym+NoxgxWHjJqe0VAbLuwOdUpbUV90BvAZwLylAfGWekCIUqUpS/VVDtLcJRcTz/Ex4D9pZ0odMCUAgDnAliTgHVmA7RkHkcW1k0vouARbXTv198dqiADEEAVGRE5ylFUdXP7x9q+uvpFSFRgFGHjLvNWZva4dQ+TGTshgEurtSMqbcwwscHIEaTw0iQSq+lN/VQrI9UBZEBjFAFwicAm5Ac7ZaTHnaL8S2zK3YsFRprsqyU6m6aCpKVATKnNYtGJUdPw0A5gORmJOakSSvZLKvkx3yfrXavfOG+s+ugxUXxOIDgukdRsPmQNun83bMrdWbvliRt2h3yG163jIHP6v7pw19QBjgIFpounedDqbYYv8gJbIdm3FCQwnrxaDTCuaiGdKcDIeTnrGGEK8BXVWHgyxTk7nYFbizC4UAsoohlAZAVC5/9ev9i976xYqV0K3kZMgu/sFHzaU7b/lyKZvHVVH/gQaBLCmOCC9y2WQ0/cfK1Lyh73MSY5SqvhdRA2mGK5DKkMxu58xy8Ca5R0Y8mw6VU/GvOgFztKgU44RYSSYwhR3PgvWdafB2p5MbezEiN9FNdnJJ3ZexKf1mwHUKFkMDEF3LdKsvDVt754fH2QlGz8Ea2ouBBvLIKffjdDnujlIC9b2RJgPhNSPgfKIUgEwVrWGfbdRX9lIxFtrEWevRFLKQWRJ343ExBLEWWsR0r0tIcRU1O3WdPQ/kpAVoRuJYh54bAwfGSIlGHMyFm3VgAWf7D45vKFo2aza3d/ZG0s2AVUBLMlJ4Oo+DrIG3PYxEuyVldvnvuwu3gD2rOGQOeyJcdaUjr8axCQLoIjy4HRAN5NB24aFe7qA3mnLAJyT5zy+r+QZy7C3ihG0csKxpYcJIJpA4d+RRZxuxmMOsmADeCzdsfCXQyunjeO0Ouh83gTI6jHyG19D+dDirT/mVx5aBf6GIAgWgNQO50G7PtdCRtdL77WmdPgdGMNE8WVSolkNizk1MjCE6MrQXJkUHmlGoVqeYWP4SNFrd8GHMB9g5iQfUxyMKA4d29C7DHrnQe+w8JKz+OTuBb9t+fKGkbwAABSgz3WflLQfOLmQyI2dwqpEZgtVBw4xJ3oBCz4GBkmJahZGVTsYjEezE2Baw0Vjzs2x7CK/BdCVlrGKBWsdEmzVVPW7vOU7Hqjd/9O99UeXQrCmGBADkNLbQ0bviZDR7fKPgaj28p0Lb6k9ugmSO10EOcMfHWtJzl8GAKCbq546g3CmaH/s3EJL2EHILzPStbmFzfRsgkMLcEsLr49uY8cPCOdwgrHZnf9MuwatpExt0p4/zYhrdgdMea3yvUu+Przq/RuDDUWQ3+8i6DTgygWUKo7S3cvGnNj5K7grKwAoQEJ6GqR3uRTa9ZywMqn9oLdFe+p+oEQiqt9FiWrXp/ywaiokh3v3EUrLEClRboq0RAJdpmoTRBizIgqIkwFjDTED7Awx+Uz/CYYxb6k/uWfhkpqDKwandjr/YG7/G0YwIidBZMswxDcwLN4oEXWjF7PLEMGRiEdqi5RWj1BhiswUDJRfQAiriJfcWLDWMqrag/XFY+uL/niv7tAv4C39E1S/CkICB0nth0C7PtcGnO0HvxmsPzG6ZOvXFzRVH4fULldAzuD7LpCcuWtCGYEeEJs1VY3UpTzdjeRMjVWaM1/9u1r8p4MnnDOR1f9rXKAt9MzYnntbgCAaLyjpuzGljPCRJqY1RWvfOrTqv097y7ZCu4J+0HnIxG12Z+bWmmN/3Xti1xKoOboZgk0aCBaAxKxCSC+8GDK6jFmQ2K73Z7wt5SAwIlE1kEY11R6i9EZkDwzCikuRI8rhVmMMUckICBhMuTDQhUiZgSGYIBoLtxM5yVkMwCkAlCeKPuoddn3WAwKEdCCoYJCUsNl2hJALlElkOpUMFhuJzeACuouzygnWWuAkN9OCKcHG4svcJetfazi6XPKW/QmBhgYADGBPawdpXS4GV/fLNkmOrI11xVsfr973C6iyCs4uV0POwDu7i7bUA2ZGgLFpGnPuMsq2LOS2bEBtYes2+zsxrf7Tkk5rCzgfNyDE4Re01o7822r6ZqLzGRtUnGEZEV13Gi0+w8HYXXnw+qINn31bceBXSHAkQucBl0O7bud/oAabsir2r7j25L4V0Fh+AIgCIFoBEjO7QUr+KEjuMGKzM7vvhxZnu82mjwTVZCdjmlV3ZNLbhygSXAudT4TaE0R4H4SMVk0qtM5HQMygLkci6/pwlqhTpxEBzClmWYFCA1xhYpJJOUYRxCTGGGfat4f9JSLNViivZwWhborKcaIX8ZYGQIgQ2Zvrqz18rbtk/RR3yVrwVWwDubEBgAGITgckdxgCrq6XgKNd75lBT23Pyr1LB9ee2ANiYgfIPe/OhWldr7jB5JLoGAHWADDV71acBLmZcjeeZujpOB6dCVDYpmy2BQbj6TAUm+sUnhNiknmip4MjnCvy0tnMfDdLzmijsYWxMKMCA4vAGJSAO//Eju+Xl26d20lrOgntCvpD+37jdjjSOvzeVFs8tvLwmt41RRuhqeoQqD4AxAPY07Iguf0gSGo/BBKzB3xsT+u8SLAlHwHAqq4joCQyagwahVI/RJChykxNvkCkXJopwGIw/JghfBKaZ2ARvgEsGtQ7ZXc3d/MITCWcNTAuJD8fQWnW/SEZxzBWMcIa4kQv4qRGQIhSNZAmeysH+at33eM5sXGQp3QzeKv2geLTGeEWZwIk5/SD1M4jISm751qGBF/t8b/Glu9fDZpCIb1gDGT2vf6WhIzuc42SCQMjvBno2owTGT6V/y+7aGfTKo+bvcSWBq11JGLJTdCS2WsLk1Pn4oTPSoMBwky1KKJUnM9raz+42eB2Sk/YJLAANop6Q4koLNQJANBQtuOBsu3zZtQeXQ4cp0JG/iBo1/3CbY7UnHVBT8Xg6qObh9YcWQ/uin0QbDIWQwIPCWkF4MjsDYlZfcGR2WO+JSV/qWhL3414SwMAIkA0KyWqnTF93JgxfbHqi1kvDUJfJuUXGYxGFm4/ImMIiMULBiG5dD0T0FmXhixbCEsI2c4L4TFsTkZY8BmyahowzarJTVmKp3yov/bQJG/lzgH+ih3gq94PQXcVUA2AEwAsyZmQmNULUjsMBEdml90AnFxfdnBQ1aH10ORuAJurF2T1mbTA1fWyO0PCs1TvXhjnEVLMOhMOS2xG3FK2cC67bv8vzVlC040x1+Rvm2WIXajxUqfTviARN65NGUKIdXZmFOu2sDKjAwXFjFEeAdbMcoJSzVJ7dPW0sp0L7m88vh54AUFahz7QruuoYqer8yJNDaS6T+65pfb4FvCW74ZgwzFQfRQAAQhWDJakXLCnF4I9vSvY0grrLckdl4gJWZt4a/IRjtdbcQhh1fSBAEPdOQpQAr31qGMPYaUiZpYjUfC0ufObQGe4BNC1HPTX6opLZg9etTNNTiJKU5bqr+4re8pGBuqPXOCv2Q/+mkMQbDgGircRCNE1WUR7IthS8yEpty8kZfdWJXvaXtnnzq8vP5hUU7IT/F4PWFO6QGb38Ttc3cbeLiWk7zYfYkY0U3sxGihsRpH7nOz4bajTzySI/O2A4hms4aiAcMYGkqf5mr+L8NTsCcfs8vHAoWjUOQaFZvHAstYOhPJ6my6cNRA1kFpXvPHl8n2LH2wo2QQ8BCAxLRfS8vtDSvu+SyV7yiEtUN/FW3lwrLt8L3iqD0Og/gRowTp9+WIA3mID0Z4OkqMdSInZICXmgOTMpUJCu82CLXU/Z0ndjwVHKRKsdQhLjQjxAVMPgTHD/MUgBTEWLWseXQ4AICCSrotgCKEQv4uqvkwiNxRqgbruxF/VX/WW5/rriyHoqQDFWwWKrwo02Q1ElYFRACyIICa4ICG1IyRkdgV7eiG1JLh2MKRZfXVl3etL90J92VGQFQT2zD6QXnjxelfh6Ecsjozt5pHp2QDDCEW2Ds+yO9/CJnFO+/5n2LFrS73/t2BzLWYIp3MyfxOBqCXFJUBtrxlbA4nawglv1kkKWptL1y3EUURJAQDgPrnzvtqjq96rPbpGCjYcAV4QIaldR0jN6w2Jmd1WSvakIqrJTtlb3ddfX1IYqC+CoLsU1KYKIIF6YCQAGChgBMAJEnCiHThLMggWJ/DWROAtiYClROAtTuAsScAJdhXx1jrgBB8WpEaM+QDCnMIAUWC6AhIjwWRG5CSmyU4iN0lE9oAW9AKVG0EL1oMWbAASbAQt4AFN8YGmaEAIAookwKIdOFsKSIlZYE3OBWtSLlic7UoEKbGEqnJSU92J3p7yg+CpKYJAIAjImgXO7EGQ1nn02yl5g9/EvKUhKggYdf7p8AfOdrP5W6wFzqJ0Phu5tTOZczjjgNDiiZzuyOX/I4r0udCSPO33YpTXW4ycEvn7atDTvrFs+8ONJ/583FO+DRTPceAYAZszGRLS8yEhowvYknLXCrakIowFH1GDKVqwvovqr+uuNlVaib8aiNwAVPEA03yAaBAw0gBjAIQR8KIAnCAB5kXAggCcIAIWRECcABjzwIgGlOhaikRTgWoaEJUC1QhQQoAyBJTpc06AJcCSEzhLKnDWdOBtaT7OknyY4611CAEQ1Zep+Gp6BhpOgK/+BPgbqkAJaoBtWZCQ0QscOectdOYOeseaqPtbRpcDYR2H2Jw1NnUP1cGxz09sRthKyt+c3kCU/iNq3dT2794c/y/+hALC6QKFUTtnKxe8pdHL012op1PXn/P0ry0RFk6HKaazBgEhimPm8IkmO/11RVc2Ve6+u6lq58hg/WGggUpAoIAg2cDmzAQpsR1IiVkg2l37eVvqfl0QRPDpZCfGMWNSkTHDzhxUu77b6viGXj5wsv69DlBGDWWBwbnAWGXMHJrSrEyTnVQLpFHFm0uCDQWyt9wqeypB9tZBwOcGSjngLWkgpXQEa2qPvbb0HrNtqYU/CFZncXRspLxJ+gLAFBCE5fWbJQMBRhjRs8WEWrw3rY0en+az1mYuTwvr6HQ2zbbYxJvHS2OJhIyxU4QbzxRV/TsW5VmngBAxqEX1NuHfZjIT2/Y53XNkDDODtoviCHVQotoVX+VAufHYOKXx6ASl8Vih4i0FGqgBxILA8Qh4QQKOtwBn0UsGTrQDlhIBS0nVWHKUYiGhHPGJJYgTvQhLjYAMCzOmWRBT7UACaYz4MpnWlE0UTx4JNGaSYCNQxQdE8YImB0AjGlCKgDERkJAInDUDBEdOiZCYv1R05i8THVmbeMPJOToAEDHkRXGK/VmsVkUL1/Mc7sCsFUrx37mB/J1Y2pliHPGnHc/wQFt0mY1zg0+fQnwG2UXE5/6dhKoWb3rkJNxpPcxmkDDeG3NavB2EAWCmyQ6ievKo7M6nwbruTHXnU6WhADS/C5jsBCYnIUREjKiAEADi+QDGfECXR4/sUiDKgA8gLHop5QOUYQ2w1IgEZzESEk9gMfkwEpOKsJhYgnmLu7kdLYQBmFTrVkaNW13szbTF4137uO3neM90HGCx1Wcy9jXnYuqwBaLR6ayRWLu9lmYjonk4eocGmcNNfyew0dxiaeuJtsYzaPMDdrp1YGslEwDGCGmx7dSoEd440vJnn3FF8AMo4wDr6kRnhIUYLkzGcbe55o4ES00mY6Q/QoS8WbgAOdvdsAVDoBZT5PAvtexdcAasvr9tM2npeTlTXK+N66TNAinnBLBoS81/JmKUEF91+Vxq4rf4mWe4S0Slq60twohdJNptOd6xxfk+1ngmygsitr6CCE5CeNoyymjVsDJrqfcfV7E4nvjH/wEI1+yzFxkQ4gSOs32GmtsMAZqZmzmNzCO2A3Y2m7bZ0QllCGf1Zv8vS6AzHO5odeFF7O4R4GmbXnumUvOnxeWA+PPsUfKmLT7McQd2o0dhY7PjyGvdXDCI+f94x3m2mVpbxnxPC0T8v6zXIY4xzRkGlnMRtCLFcHWzG+MAW+JMt2EL/dtSqZb6t2fyfm0FBUPpdFuDQQxO0VK20UJwO/NrHNZChMgSq3kPyfizbtG/gaI+OyrwtpEVyCKvZVhW/IwCQMx7timza+kZCGV3zT1jESVVi+/T1mcxRCM//We0uVIp3s9OJziwmHuPz3ohAQCj9JxmGG3JWEIXI4aDfsYBA+NY4hOYgB6DeIM/p192nNU1iJ0+bctOpMP59IyPhTGI99mtrF4au4hDgSTeg9uGzYS18dqaCxidxn1gcY7rlOOOEzQiN9GWNtS/+zk5V5uleX4tAzFwKq23temsswGO4gWCVi9QxC7YEgW5zQ+/8UCZk2OR6Slr5tqgNtzQ5pDetj7kp/PQRFF5GJwy7BX5gDdX356xh0DsIj41sEXvrDHqQ6iFZ6/V5yaMxwC08fhx2zJgekZiPCxsDNzWxdpWLtC5wFTirRvMYh4YiLPL4tCgjqHv18IBthQ5USu71RlfjDYuwsiHshXlpvADHZE5oOYXbcu70GmkgacEmDhyXW0ammk5hQeIs0BNoKstwb/ZIBe7+0coOLe4cCLk9NuKabE4D3QI84l8bWwWEls2tLAZtpa/NEeHZwCR/olnzXOIBA9Pp1xhzZdD0SWH+e9mqcsxANlpn0xz8+bnQHiyVSrqaR5zPKvs0+n9nm3Ebiu7sSXdvjYdX6wXRjNKwSii9tclF85wQAfaYGXWAr/gTAC21kbgzxRIPJPn/3TOq7nW4ynHewaTu6fcz5YyptZBqtapxC0BbM3tIGfFPmSs2agemZnEJSg1t2tG7kqtINPnOn2DVtJOFlMKhEC+Nga7ZrO/ZrIEFltGtQFwRq1kKbEmwvGOCbV2Ldq4g7Z4HLGZRGyZ2Mx9PZPnP973p40lnUVZHpvBmsGgJewmboZwyhDJOSRntMWircXXNoPSnqkH5OmwH88pSeV0qM4t/O7/lZZlqyVEWzM/iBJmPXW3a2YH/H8hVf53/zmTIbk23e+Ia3i6z0fEBWbxWWtn+sDFo4lCG1llLT2UMcfalp0atRDVTwu3iImqLKLePqvMoBnSUzxc5lTcpZUduIXrcDr3ryU8ps2BrQUgN/b/WrpnEOffpxMM0Llf2Wds4trS/50JoBx7XVucSG45IESnEegMU2JkmP0x1MLNZ4DhFDCzjamYeazNafwziDsh17Yb2AoCHFN/RQ7FhE+hjcEuwkMx/titeS7Gu0aZF0TfN3TqgxRKgWP/vy2gcIsLPDYAxSnLUDMvi2J2niEo2mIJc66C4WkschaHedmGc2uxwxOxOOm5OdY4m0Uz1xA3t2hb7nNHceD1IBD6kRnhYwVNIGzIEZfUEm1vjlA8u/PIt4tZICG5NHbqBY79vIihDnRKoImo3eNmMuFghuI+xPEuNAoFS9TseRtakRDZCYjUvGOnXOOW7hWD+K3SuA9gxP00HvDmsxWGWt17W92tz2gitPn3in7+YjanWPylhSNHbQw6LLJtezqBLHIjQeFrHdpEzRNFEUcey4Fg8XA/1OIajfLxaCVw/n/fQMgUtrP3MAAAAABJRU5ErkJggg==';

    function attemptSheetHtml(a) {
      // Admin can replace this in Dev Console → 🎨 Site branding → "PDF watermark"; falls back to
      // the built-in Evolve+ mark when nothing's been uploaded there.
      const wmSrc = siteBranding.pdfWatermarkImageDataUrl || `data:image/png;base64,${RESULT_PDF_WATERMARK_B64}`;
      const s = a.schemeSnapshot || {};
      const qs = a.questionsSnapshot || [];
      let right = 0, wrong = 0;
      qs.forEach((q, i) => { const c = a.userSelections[i + 1]; if (c === q.correct) right++; else if (c) wrong++; });
      const skipped = qs.length - right - wrong;
      // BUG FIX: this used to show only ONE of name/email (name if present, else email), so on any
      // attempt where the name was blank (or just as a matter of format) the candidate's email never
      // showed at all, and vice versa. The header line should show both whenever both are known, same
      // as the payment Receipt does ("Student" row: name + email).
      const who = [a.userName, a.userEmail].filter(Boolean).join(' · ');
      const rows = qs.map((q, i) => {
        const c = a.userSelections[i + 1];
        const status = !c ? 'skipped' : c === q.correct ? 'right' : 'wrong';
        const marks = status === 'right' ? `+${(+s.marksCorrect || 0).toFixed(2)}` : status === 'wrong' ? `−${(+s.marksWrong || 0).toFixed(2)}` : '0.00';
        const hasKn = q.q_kn && q.q_kn !== q.q_en;
        const opts = ['A', 'B', 'C', 'D'].map((l, k) => {
          const en = (q.options_en || [])[k] || '';
          const kn = (q.options_kn || [])[k] || '';
          const cls = l === q.correct ? 'opt key' : (l === c ? 'opt picked' : 'opt');
          const mark = l === q.correct ? '✓' : (l === c ? '✗' : '');
          return `<div class="${cls}"><b>${l}.</b> ${escapeHtml(en)}${kn && kn !== en ? ` <span class="kn">/ ${escapeHtml(kn)}</span>` : ''} <span class="mark">${mark}</span></div>`;
        }).join('');
        return `
          <section class="q">
            <div class="qhead"><b>Q${i + 1}</b>${q.subject ? ` <span class="subj">${escapeHtml(q.subject)}</span>` : ''}
              <span class="st ${status}">${status === 'right' ? 'Correct' : status === 'wrong' ? 'Wrong' : 'Not answered'} · ${marks}</span></div>
            <div class="qt">${renderQuestionTextHtml(q.q_en || '')}</div>
            ${hasKn ? `<div class="qt kn">${renderQuestionTextHtml(q.q_kn)}</div>` : ''}
            ${isRealImageUrl(q.image_url) ? `<img class="qimg" src="${escapeHtml(q.image_url)}" alt="Question diagram" />` : ''}
            ${isRealImageUrl(q.image_url_kn) && q.image_url_kn !== q.image_url ? `<img class="qimg" src="${escapeHtml(q.image_url_kn)}" alt="Question diagram (Kannada)" />` : ''}
            ${opts}
            <p class="ans">Your answer: <b>${c || '—'}</b> · Correct answer: <b>${escapeHtml(q.correct)}</b>${(Array.isArray(q.askedInYears) && q.askedInYears.length) ? `<span class="pyq">⭐ Asked in ${escapeHtml(q.askedInYears.join(', '))}</span>` : ''}</p>
            ${q.exp ? `<div class="exp"><b>Explanation:</b> ${escapeHtml(q.exp)}</div>` : ''}
            ${q.exp_kn ? `<div class="exp kn">${escapeHtml(q.exp_kn)}</div>` : ''}
            ${isRealImageUrl(q.exp_image_url) ? `<img class="expimg" src="${escapeHtml(q.exp_image_url)}" alt="Explanation diagram" />` : ''}
            ${isRealImageUrl(q.exp_image_url_kn) && q.exp_image_url_kn !== q.exp_image_url ? `<img class="expimg" src="${escapeHtml(q.exp_image_url_kn)}" alt="Explanation diagram (Kannada)" />` : ''}
          </section>`;
      }).join('');
      return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>${escapeHtml(a.paperTitle)} - answers</title>
        <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+Kannada:wght@400;700&display=swap" rel="stylesheet">
        <style>
          @page { size: A4; margin: 14mm; }
          body { font-family: system-ui, "Noto Sans Kannada", sans-serif; color: #0f172a; font-size: 12px; line-height: 1.5; margin: 0; }
          h1 { font-size: 18px; margin: 0 0 2px; } .meta { color: #475569; margin: 0 0 10px; }
          .sum { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; margin: 10px 0 16px; }
          .sum div { border: 1px solid #cbd5e1; border-radius: 6px; padding: 6px 8px; } .sum b { display: block; font-size: 15px; }
          .q { border-top: 1px solid #e2e8f0; padding: 10px 0; break-inside: avoid; }
          .qhead { display: flex; gap: 8px; align-items: center; } .subj { font-size: 10px; background: #f1f5f9; padding: 1px 6px; border-radius: 4px; }
          .st { margin-left: auto; font-weight: 700; font-size: 11px; } .st.right { color: #047857; } .st.wrong { color: #be123c; } .st.skipped { color: #64748b; }
          .qt { margin: 4px 0; font-weight: 600; } .kn { font-weight: 400; color: #334155; }
          /* renderQuestionTextHtml() output (js/02_pricing_master_storage.js) -- this is a standalone
             printable document with no access to css/main.css, so its .qtext-line/.match-table rules
             are duplicated here rather than shared. */
          .qtext-line { margin: 0 0 4px; } .qtext-line:last-child { margin-bottom: 0; }
          .match-table { border-collapse: collapse; margin: 4px 0; width: 100%; max-width: 420px; }
          .match-table td { border: 1px solid #cbd5e1; padding: 3px 8px; vertical-align: top; }
          .match-table tr:first-child td { background: #f8fafc; }
          .pyq { display: inline-block; padding: 1px 5px; border-radius: 4px; background: #fef3c7; color: #92400e; font-weight: 700; font-size: 10px; margin-left: 4px; }
          .opt { padding: 2px 6px; border-radius: 4px; margin: 1px 0; } .opt.key { background: #d1fae5; } .opt.picked { background: #ffe4e6; }
          .mark { font-weight: 700; } .ans { margin: 4px 0; color: #334155; }
          .exp { background: #f8fafc; border-left: 3px solid #f59e0b; padding: 5px 8px; margin-top: 4px; }
          .qimg, .expimg { max-width: 100%; max-height: 220px; display: block; margin: 6px 0; border: 1px solid #cbd5e1; border-radius: 4px; break-inside: avoid; }
          .foot { color: #94a3b8; font-size: 10px; margin-top: 14px; }
          .noprint { background: #fffbeb; border: 1px solid #fde68a; padding: 8px 10px; border-radius: 6px; margin-bottom: 10px; }
          @media print { .noprint { display: none; } }
          .wm { position: fixed; top: 50%; left: 50%; width: 340px; max-width: 60%;
            transform: translate(-50%, -50%) rotate(-28deg); opacity: .12; z-index: -1;
            pointer-events: none; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        </style></head><body>
        <img class="wm" src="${wmSrc}" alt="" />
        <div class="noprint">In the print window, choose <b>Save as PDF</b> as the printer (on phones: Share → Print → Save as PDF).</div>
        <h1>${escapeHtml(a.paperTitle)}${a.mode === 'practice' ? ' <span style="font-size:11px;font-weight:700;color:#b45309;background:#fef3c7;border-radius:4px;padding:2px 7px;vertical-align:middle;">PRACTICE MODE</span>' : ''}${a.mode === 'difficult' ? ' <span style="font-size:11px;font-weight:700;color:#9f1239;background:#ffe4e6;border-radius:4px;padding:2px 7px;vertical-align:middle;">DIFFICULT MODE</span>' : ''}</h1>
        <p class="meta">${escapeHtml(who)}${who ? ' · ' : ''}Attempted ${escapeHtml(a.date)} · ${escapeHtml(a.schemeDesc || '')}${a.mode === 'practice' ? ' · Untimed, answer shown after each question' : ''}${a.mode === 'difficult' ? ' · Answers were locked once chosen' : ''}</p>
        <div class="sum">
          <div>Score<b>${a.score} / ${a.maxMarks}</b></div><div>Accuracy<b>${a.accuracy}%</b></div>
          <div>Correct<b>${right}</b></div><div>Wrong<b>${wrong}</b></div><div>Not answered<b>${skipped}</b></div>
        </div>
        <p class="meta">Result: <b>${a.passed ? 'Cleared the cutoff' : 'Below the cutoff'}</b>${s.cutoff !== undefined ? ` (cutoff ${s.cutoff})` : ''}. Green = correct answer, pink = your wrong choice.</p>
        ${rows}
        <p class="foot">${escapeHtml(pricingMaster.payeeName || "Evolve+")} · Generated ${new Date().toLocaleString('en-IN')} · For personal study only.</p>
        </body></html>`;
    }

    function downloadAttemptPdf(attemptId) {
      const a = (isAdmin() ? userAttempts : getVisibleAttempts()).find(x => x.id === attemptId);
      if (!a) return alert('That attempt could not be found.');
      const html = attemptSheetHtml(a);
      const printDoc = w => {
        const go = () => { try { w.focus(); w.print(); } catch (err) { /* user can still print manually */ } };
        if (w.document.fonts && w.document.fonts.ready) w.document.fonts.ready.then(() => setTimeout(go, 250));
        else setTimeout(go, 600);
      };
      const win = window.open('', '_blank');
      if (win) {
        win.document.open();
        win.document.write(html);
        win.document.close();
        printDoc(win);
        return;
      }
      // pop-ups blocked: print from a hidden frame instead
      const frame = document.createElement('iframe');
      frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
      document.body.appendChild(frame);
      frame.contentDocument.open();
      frame.contentDocument.write(html);
      frame.contentDocument.close();
      printDoc(frame.contentWindow);
      setTimeout(() => frame.remove(), 60000);
    }

    async function computeAndShowPercentile(attempt) {
      const el = document.getElementById('rev-stat-percentile');
      if (!el) return;
      el.innerText = '…';
      try {
        const { data, error } = await supabaseClient
          .from('attempts')
          .select('score')
          .eq('paper_id', attempt.paperId)
          .neq('mode', 'practice'); // untimed/answers-shown-live attempts don't compare fairly to real ones
        if (error) throw error;
        const scores = (data || []).map(r => parseFloat(r.score)).filter(v => !isNaN(v));
        if (scores.length < 2) {
          el.innerText = '—';
          el.title = 'Not enough peers on this paper yet for a percentile';
          return;
        }
        const my = parseFloat(attempt.score);
        const below = scores.filter(s => s < my).length;
        const pct = Math.round((below / scores.length) * 100);
        el.innerText = `${pct}%`;
        el.title = `You scored better than ${below} of ${scores.length} attempters on this paper`;
      } catch (err) {
        console.error('percentile fetch failed:', fmtErr(err));
        el.innerText = '—';
        el.title = 'Could not load peer stats';
      }
    }

    function openAttemptReview(attemptId) {
      const attempt = getVisibleAttempts().find(a => a.id === attemptId);
      if (!attempt) return alert('Attempt record not found.');

      activeReviewAttempt = attempt;
      const s = attempt.schemeSnapshot;

      document.getElementById('rev-modal-badge').innerText = attempt.badge;
      document.getElementById('rev-modal-title').innerText = `${attempt.paperTitle} - Solution Key`;
      document.getElementById('rev-modal-meta').innerText = `Attempted on ${attempt.date} • Pattern: ${attempt.schemeDesc}`;

      document.getElementById('rev-stat-score').innerText = `${attempt.score} / ${attempt.maxMarks}`;
      document.getElementById('rev-stat-accuracy').innerText = `${attempt.accuracy}%`;

      let correctCount = 0, wrongCount = 0;
      attempt.questionsSnapshot.forEach((q, idx) => {
        const ch = attempt.userSelections[idx + 1];
        if (ch === q.correct) correctCount++;
        else if (ch) wrongCount++;
      });

      document.getElementById('rev-stat-correct').innerText = correctCount;
      document.getElementById('rev-stat-wrong').innerText = wrongCount;

      // Time-per-question breakdown (absent on attempts taken before this was tracked, and on
      // Practice Mode attempts, which are untimed/one-at-a-time already -- questionTimes is just
      // {} for those, so this degrades to "--" and an empty insight line rather than an error).
      const qTimes = attempt.questionTimes || {};
      const timedEntries = Object.entries(qTimes).map(([q, t]) => [parseInt(q, 10), t]).filter(([, t]) => t > 0);
      const avgTimeEl = document.getElementById('rev-stat-avgtime');
      const insightEl = document.getElementById('rev-time-insight');
      if (avgTimeEl) {
        avgTimeEl.innerText = timedEntries.length
          ? fmtQTime(timedEntries.reduce((n, [, t]) => n + t, 0) / timedEntries.length)
          : '--';
      }
      if (insightEl) {
        const slowest = [...timedEntries].sort((a, b) => b[1] - a[1]).slice(0, 3);
        insightEl.innerText = slowest.length
          ? `⏱ Spent longest on: ${slowest.map(([q, t]) => `Q${q} (${fmtQTime(t)})`).join(', ')}`
          : '';
      }

      // Percentile: fetch scores from ALL attempts of the same paper across all students,
      // compute what fraction scored below this student. Async because it's a cloud query;
      // the box shows "…" until it resolves. If it fails, hide the value.
      computeAndShowPercentile(attempt);

      myCorrections = {}; // never show another paper's "suggested" badges
      filterReviewQuestions('all');
      openModal('review-attempt-modal');
      loadMyCorrections(attempt); // fills in "Under review / Fixed ✓" badges on the question cards
    }

    function filterReviewQuestions(filter) {
      if (!activeReviewAttempt) return;

      document.querySelectorAll('.rev-filter-btn').forEach(b => {
        if (b.dataset.filter === filter) {
          b.className = "rev-filter-btn px-2.5 py-1 rounded bg-slate-900 text-white font-bold";
        } else {
          b.className = "rev-filter-btn px-2.5 py-1 rounded bg-slate-100 text-slate-700 hover:bg-slate-200 font-bold";
        }
      });

      const container = document.getElementById('review-questions-stream');
      container.innerHTML = '';

      const questions = activeReviewAttempt.questionsSnapshot;
      const selections = activeReviewAttempt.userSelections;
      const s = activeReviewAttempt.schemeSnapshot;

      let renderedCount = 0;

      questions.forEach((q, idx) => {
        const qNum = idx + 1;
        const choice = selections[qNum] || null;
        const isRight = choice === q.correct;
        const isSkipped = !choice;

        // Apply filtering logic
        if (filter === 'correct' && !isRight) return;
        if (filter === 'incorrect' && (isRight || isSkipped)) return;
        if (filter === 'skipped' && !isSkipped) return;

        renderedCount++;
        const card = document.createElement('div');
        card.className = `p-4 rounded-xl border ${isRight ? 'bg-emerald-50/40 border-emerald-200' : (isSkipped ? 'bg-slate-50 border-slate-200' : 'bg-rose-50/40 border-rose-200')}`;

        // Options visual breakdown
        let optsHtml = '';
        ['A', 'B', 'C', 'D'].forEach((l, i) => {
          let optStyle = "border-slate-200 bg-white text-slate-700";
          if (l === q.correct) optStyle = "border-emerald-500 bg-emerald-100 text-emerald-950 font-bold";
          else if (l === choice) optStyle = "border-rose-500 bg-rose-100 text-rose-950 font-bold";

          optsHtml += `
            <div class="flex items-center space-x-2 p-2 rounded-lg border ${optStyle} text-[11px]">
              <span class="w-5 h-5 rounded-full flex items-center justify-center font-bold bg-slate-900 text-white text-[10px]">${l}</span>
              <span>${q.options_en[i]}</span>
            </div>
          `;
        });

        const qTime = (activeReviewAttempt.questionTimes || {})[qNum];
        card.innerHTML = `
          <div class="flex justify-between items-center border-b pb-2 mb-2">
            <span class="font-bold text-slate-900">Question ${qNum}${q.subject ? ` <span class="ml-1 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-medium">${escapeHtml(q.subject)}</span>` : ''} ${askedBadgeHtml(q)}</span>
            <span class="flex items-center gap-2">
              <span data-corr-chip="${qNum}">${correctionChipHtml(qNum)}</span>
              ${qTime ? `<span class="text-[10px] text-slate-400 font-mono" title="Time spent viewing this question">⏱ ${fmtQTime(qTime)}</span>` : ''}
              <span class="font-bold px-2 py-0.5 rounded text-[10px] ${isRight ? 'bg-emerald-100 text-emerald-800' : (isSkipped ? 'bg-slate-200 text-slate-700' : 'bg-rose-100 text-rose-800')}">
                ${isRight ? `Correct (+${s.marksCorrect})` : (isSkipped ? 'Unattempted (0.00)' : `Incorrect (-${s.marksWrong})`)}
              </span>
            </span>
          </div>
          <div class="font-medium text-slate-900 mb-1 leading-relaxed">${renderQuestionTextHtml(q.q_en)}</div>
          <div class="text-slate-600 font-kannada text-xs mb-3 leading-relaxed">${renderQuestionTextHtml(q.q_kn || '')}</div>
          ${isRealImageUrl(q.image_url) ? `<img src="${escapeHtml(q.image_url)}" alt="Question diagram" class="max-w-full max-h-64 rounded-lg border border-slate-200 mb-3 mx-auto block" />` : ''}
          ${isRealImageUrl(q.image_url_kn) && q.image_url_kn !== q.image_url ? `<img src="${escapeHtml(q.image_url_kn)}" alt="Question diagram (Kannada)" class="max-w-full max-h-64 rounded-lg border border-slate-200 mb-3 mx-auto block" />` : ''}
          <div class="grid grid-cols-1 md:grid-cols-2 gap-2 mb-3">${optsHtml}</div>
          <div class="p-2.5 bg-white rounded-lg border border-slate-200 text-[11px] text-slate-600">
            <b class="text-slate-800">Official Solution & Syllabus Note:</b> ${q.exp}
            ${isRealImageUrl(q.exp_image_url) ? `<img src="${escapeHtml(q.exp_image_url)}" alt="Explanation diagram" class="max-w-full max-h-64 rounded-lg border border-slate-200 mt-1.5 mx-auto block" />` : ''}
            ${q.exp_kn ? `<div class="mt-1 font-kannada" style="font-family:'Noto Sans Kannada',sans-serif">${q.exp_kn}</div>` : ''}
            ${isRealImageUrl(q.exp_image_url_kn) && q.exp_image_url_kn !== q.exp_image_url ? `<img src="${escapeHtml(q.exp_image_url_kn)}" alt="Explanation diagram (Kannada)" class="max-w-full max-h-64 rounded-lg border border-slate-200 mt-1.5 mx-auto block" />` : ''}
          </div>
        `;
        container.appendChild(card);
      });

      if (renderedCount === 0) {
        container.innerHTML = `
          <div class="p-8 text-center text-slate-400">No questions found matching this filter category.</div>
        `;
      }
    }

