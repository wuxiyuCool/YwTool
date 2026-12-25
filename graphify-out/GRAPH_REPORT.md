# Graph Report - SgTool  (2026-12-25)

## Corpus Check
- 130 files · ~175,719 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 3 file(s) not represented in the graph (top: (none) 1, .jsonl 1, .bat 1)

## Summary
- 2600 nodes · 6758 edges · 138 communities (109 shown, 29 thin omitted)
- Extraction: 92% EXTRACTED · 8% INFERRED · 0% AMBIGUOUS · INFERRED: 555 edges (avg confidence: 0.85)
- Token cost: 2,847 input · 1,923 output

## Community Hubs (Navigation)
- Database Operations
- UI Components
- LLM Integration
- Task Management
- Error Handling
- ETL Pipeline
- Session Management
- Handler Utilities
- Configuration
- Module 10
- Module 11
- Module 12
- Module 13
- Module 14
- Module 15
- Module 16
- Module 17
- Module 18
- Module 19
- Module 20
- Module 21
- Module 22
- Module 23
- Module 24
- Module 25
- Module 26
- Module 27
- Module 28
- Module 29
- Module 30
- Module 31
- Module 32
- Module 33
- Module 34
- Module 35
- Module 36
- Module 37
- Module 38
- Module 39
- Module 40
- Module 41
- Module 42
- Module 43
- Module 44
- Module 45
- Module 46
- Module 47
- Module 48
- Module 49
- Module 50
- Module 51
- Module 52
- Module 53
- Module 54
- Module 55
- Module 56
- Module 57
- Module 58
- Module 59
- Module 60
- Module 61
- Module 62
- Module 63
- Module 64
- Module 65
- Module 66
- Module 67
- Module 68
- Module 69
- Module 70
- Module 71
- Module 72
- Module 73
- Module 74
- Module 75
- Module 76
- Module 77
- Module 78
- Module 79
- Module 80
- Module 81
- Module 82
- Module 83
- Module 84
- Module 85
- Module 86
- Module 87
- Module 88
- Module 89
- Module 90
- Module 91
- Module 92
- Module 93
- Module 94
- Module 95
- Module 96
- Module 97
- Module 98
- Module 99
- Module 100
- Module 101
- Module 102
- Module 103
- Module 104
- Module 105
- Module 106
- Module 107
- Module 108
- Module 109
- Module 110
- Module 111
- Module 112
- Module 113
- Module 114
- Module 115
- Module 116
- Module 117
- Module 118
- Module 119
- Module 120
- Module 121
- Module 122
- Module 123
- Module 124
- Module 125
- Module 126
- Module 127

## God Nodes (most connected - your core abstractions)
1. `constructor()` - 187 edges
2. `toast()` - 122 edges
3. `esc()` - 118 edges
4. `persist()` - 59 edges
5. `write()` - 58 edges
6. `list()` - 55 edges
7. `esc()` - 53 edges
8. `guardAdmin()` - 53 edges
9. `setup()` - 49 edges
10. `find()` - 47 edges

## Surprising Connections (you probably didn't know these)
- `reportTest()` --indirect_call--> `s()`  [INFERRED]
  outputs/agent-review.cjs → src/renderer/vendor/xterm/xterm.mjs
- `tail()` --calls--> `projectOne()`  [EXTRACTED]
  outputs/agent-review.cjs → src/main/runtime/session.js
- `listTickets()` --calls--> `list()`  [EXTRACTED]
  src/main/agentCollect.js → src/main/store.js
- `runAssignment()` --calls--> `setApprover()`  [EXTRACTED]
  src/main/agent/dispatcher.js → src/main/agent/approval.js
- `answerAttention()` --calls--> `enqueueSteer()`  [EXTRACTED]
  src/main/agent/attention.js → src/main/runtime/loop.js

## Import Cycles
- 2-file cycle: `src/main/agent/attention.js -> src/main/agent/dispatcher.js -> src/main/agent/attention.js`
- 2-file cycle: `src/main/agent/attention.js -> src/main/agent/reporter.js -> src/main/agent/attention.js`
- 2-file cycle: `src/main/agent/attention.js -> src/main/agent/writeback.js -> src/main/agent/attention.js`
- 2-file cycle: `src/main/agent/dispatcher.js -> src/main/agent/ticketLedger.js -> src/main/agent/dispatcher.js`
- 3-file cycle: `src/main/agent/shared.js -> src/main/scheduler.js -> src/main/agentRouter.js -> src/main/agent/shared.js`
- 3-file cycle: `src/main/agent/attention.js -> src/main/agent/dispatcher.js -> src/main/agent/reporter.js -> src/main/agent/attention.js`
- 3-file cycle: `src/main/agent/attention.js -> src/main/agent/ticketLedger.js -> src/main/agent/dispatcher.js -> src/main/agent/attention.js`
- 3-file cycle: `src/main/agent/assessment.js -> src/main/agent/ticketLedger.js -> src/main/agent/dispatcher.js -> src/main/agent/assessment.js`
- 3-file cycle: `src/main/agent/dispatcher.js -> src/main/agent/reporter.js -> src/main/agent/ticketLedger.js -> src/main/agent/dispatcher.js`
- 4-file cycle: `src/main/agent/assessment.js -> src/main/agent/shared.js -> src/main/scheduler.js -> src/main/agentRouter.js -> src/main/agent/assessment.js`
- 4-file cycle: `src/main/agent/approval.js -> src/main/scheduler.js -> src/main/agentRouter.js -> src/main/agent/attention.js -> src/main/agent/approval.js`
- 4-file cycle: `src/main/agent/attention.js -> src/main/agent/shared.js -> src/main/scheduler.js -> src/main/agentRouter.js -> src/main/agent/attention.js`
- 4-file cycle: `src/main/agent/approval.js -> src/main/scheduler.js -> src/main/agentRouter.js -> src/main/agent/dispatcher.js -> src/main/agent/approval.js`
- 4-file cycle: `src/main/agent/dispatcher.js -> src/main/agent/shared.js -> src/main/scheduler.js -> src/main/agentRouter.js -> src/main/agent/dispatcher.js`
- 4-file cycle: `src/main/agent/reporter.js -> src/main/agent/shared.js -> src/main/scheduler.js -> src/main/agentRouter.js -> src/main/agent/reporter.js`
- 4-file cycle: `src/main/agent/approval.js -> src/main/scheduler.js -> src/main/agentRouter.js -> src/main/agent/ticketLedger.js -> src/main/agent/approval.js`
- 4-file cycle: `src/main/agent/shared.js -> src/main/scheduler.js -> src/main/agentRouter.js -> src/main/agent/ticketLedger.js -> src/main/agent/shared.js`
- 4-file cycle: `src/main/agent/shared.js -> src/main/scheduler.js -> src/main/agentRouter.js -> src/main/agent/writeback.js -> src/main/agent/shared.js`
- 4-file cycle: `src/main/agent/assessment.js -> src/main/agent/ticketLedger.js -> src/main/agent/dispatcher.js -> src/main/agent/attention.js -> src/main/agent/assessment.js`
- 4-file cycle: `src/main/agent/attention.js -> src/main/agent/reporter.js -> src/main/agent/ticketLedger.js -> src/main/agent/dispatcher.js -> src/main/agent/attention.js`

## Communities (138 total, 29 thin omitted)

### Community 1 - "Database Operations"
Cohesion: 0.06
Nodes (86): api, demoMode, action(), resource(), card(), descList(), notice(), searchBox() (+78 more)

### Community 2 - "UI Components"
Cohesion: 0.06
Nodes (91): actionsHtml(), actionsRow(), agentScope, answerApproval(), appendMessage(), applyWidth(), approvalQueue, atBottom() (+83 more)

### Community 3 - "LLM Integration"
Cohesion: 0.08
Nodes (64): expireOpen(), isEnabled(), onExecModeChange(), rememberApproved(), request(), writeAudit(), assessTrigger(), briefTicket() (+56 more)

### Community 4 - "Task Management"
Cohesion: 0.07
Nodes (68): fmtSize(), mount(), kubeOverviewHtml(), openClusterDrawer(), fillForm(), paintTable(), openHostDrawer(), fillForm() (+60 more)

### Community 5 - "Error Handling"
Cohesion: 0.03
Nodes (65): addEncoding(), addProtocol(), _afterResize(), _arrowPointerDown(), bell(), ca(), carriageReturn(), _checkReadonlyOptions() (+57 more)

### Community 6 - "ETL Pipeline"
Cohesion: 0.07
Nodes (53): ADMIN_ONLY, authorize(), changePassword(), classify(), current(), dropAllSessions(), findUser(), getSession() (+45 more)

### Community 7 - "Session Management"
Cohesion: 0.10
Nodes (52): toolCatalog(), activateProfile(), AGENT_DEFAULTS, agentState(), DEFAULT_CONFIG, deleteProfile(), DIALECTS, EFFORT_LEVELS (+44 more)

### Community 8 - "Handler Utilities"
Cohesion: 0.08
Nodes (49): addAttention(), pushReport(), collectorAlert(), crypto, deleteCollector(), ENVELOPE_KEYS, { exec }, execScript() (+41 more)

### Community 9 - "Configuration"
Cohesion: 0.07
Nodes (45): { app }, crypto, encrypt(), fs, getKey(), keyFilePath(), path, SCRYPT_PARAMS (+37 more)

### Community 10 - "Module 10"
Cohesion: 0.10
Nodes (51): invoke(), openEditor(), answerAttention(), ATT_KIND, attention, badge(), collectorOp(), collectors (+43 more)

### Community 11 - "Module 11"
Cohesion: 0.05
Nodes (52): _addMouseDownListeners(), _areCoordsInSelection(), _askForLink(), _checkLinkProviderResult(), Ci(), _clearCurrentLink(), clearSelection(), _convertViewportColToCharacterIndex() (+44 more)

### Community 12 - "Module 12"
Cohesion: 0.08
Nodes (44): assertUsable(), buildMessages(), callWithTools(), callWithToolsStream(), chatStream(), complete(), anthropicBody(), applyParams() (+36 more)

### Community 13 - "Module 13"
Cohesion: 0.10
Nodes (39): assert, brief, check(), history, msg(), reportTest(), t, tail() (+31 more)

### Community 14 - "Module 14"
Cohesion: 0.06
Nodes (44): _bindKeys(), bindMouse(), cancel(), cancelAndSet(), _checkProposedApi(), compositionend(), _createRenderer(), deregisterCharacterJoiner() (+36 more)

### Community 15 - "Module 15"
Cohesion: 0.08
Nodes (36): render(), render(), render(), render(), render(), render(), render(), render() (+28 more)

### Community 16 - "Module 16"
Cohesion: 0.08
Nodes (37): approvedHit(), approverOf(), approvers, buildPayload(), canonicalJson(), classify(), commandText(), crypto (+29 more)

### Community 17 - "Module 17"
Cohesion: 0.12
Nodes (37): CAST_CLASS, CASTS, classOfDbType(), compatOf(), MODE_HINT, mount(), applyTask(), autoMap() (+29 more)

### Community 18 - "Module 18"
Cohesion: 0.10
Nodes (31): appendLine(), cleanup(), closeFd(), dayStamp(), ensureOnce(), fdCache, fs, listFiles() (+23 more)

### Community 19 - "Module 19"
Cohesion: 0.06
Nodes (33): ALL_ADMIN, demoAccounts, demoAgentAttention, demoAgentTickets, demoAgentTriggers, demoAiAgentConfig, demoAiConfig, demoAiHistory (+25 more)

### Community 20 - "Module 20"
Cohesion: 0.07
Nodes (33): Ao(), _cancelCallback(), clear(), _createDeadline(), digest(), dispose(), end(), enqueue() (+25 more)

### Community 21 - "Module 21"
Cohesion: 0.10
Nodes (27): setup(), clearHistory(), deleteCase(), { execFile }, http, https, listCases(), listHistory() (+19 more)

### Community 22 - "Module 22"
Cohesion: 0.10
Nodes (29): CAST_NAMES, cellText(), csvEscape(), csvRow(), decodeTextFile(), detectDelimiter(), electronDialog(), EXT_FILTERS (+21 more)

### Community 23 - "Module 23"
Cohesion: 0.09
Nodes (28): refresh(), submitSaveForm(), createLifecycle(), AGENT_TOGGLES, render(), RISK_BADGE, openEditor(), invalidate() (+20 more)

### Community 24 - "Module 24"
Cohesion: 0.12
Nodes (27): buildSession(), decodeFrame(), decodeLink(), decodeNet(), dnsQuery(), finalizeLive(), fmtIp4(), fmtIp6() (+19 more)

### Community 25 - "Module 25"
Cohesion: 0.07
Nodes (31): addCsiHandler(), addDcsHandler(), addEscHandler(), addOscHandler(), bl(), Bs(), clearCsiHandler(), clearDcsHandler() (+23 more)

### Community 26 - "Module 26"
Cohesion: 0.14
Nodes (29): apiRequest(), authHeaders(), composeEnv(), containerAction(), containerLogs(), demuxStream(), dockerInfo(), dropBridge() (+21 more)

### Community 27 - "Module 27"
Cohesion: 0.12
Nodes (24): setup(), b64url(), cipher(), cipherList(), CIPHERS, codec(), crypto, driverStatus() (+16 more)

### Community 28 - "Module 28"
Cohesion: 0.12
Nodes (27): ADD_FIELDS, ADD_KINDS, CHARSET, expireState(), genPassword(), KIND_FILTERS, KIND_TONE, mount() (+19 more)

### Community 29 - "Module 29"
Cohesion: 0.10
Nodes (26): author, description, devDependencies, axios@^1.7.9, base-64@^1.0.0, canvas@^3.0.1, electron@^33.3.1, @electron-forge/cli@^7.6.0 (+18 more)

### Community 30 - "Module 30"
Cohesion: 0.10
Nodes (18): createGuardedIpc(), createWindow(), registerIpc(), attach(), buildTemplate(), domainEnabled(), { Menu, app }, pageEnabled() (+10 more)

### Community 31 - "Module 31"
Cohesion: 0.10
Nodes (26): buffer(), _createArrow(), _createSlider(), e(), emit(), filter(), forEach(), loadAddon() (+18 more)

### Community 32 - "Module 32"
Cohesion: 0.16
Nodes (23): cancelJob(), createJob(), _drain(), exportInst(), getJob(), instances, listJobs(), notify() (+15 more)

### Community 33 - "Module 33"
Cohesion: 0.09
Nodes (24): addCodepointToCell(), Ce(), _createHyperlink(), _finishHyperlink(), get(), _getCurrentLinkId(), _getCyclicIndex(), getString() (+16 more)

### Community 34 - "Module 34"
Cohesion: 0.19
Nodes (22): RFC-4648, b64Decode(), b64Encode(), base32Decode(), base32Encode(), crc32(), mount(), outBox() (+14 more)

### Community 35 - "Module 35"
Cohesion: 0.11
Nodes (23): Al(), _batchedMemoryCleanup(), Cn(), fillViewportRows(), getBlankLine(), _getCorrectBufferLength(), getNullCell(), hasSelection() (+15 more)

### Community 36 - "Module 36"
Cohesion: 0.13
Nodes (23): backspace(), deleteChars(), deleteColumns(), deleteLines(), _eraseAttrData(), eraseChars(), _eraseInBufferLine(), eraseInDisplay() (+15 more)

### Community 37 - "Module 37"
Cohesion: 0.13
Nodes (19): { contextBridge, ipcRenderer }, electron, applySnapshot(), ARRAY_COLLECTIONS, crypto, deriveKey(), { dialog }, filePathPathsLabel() (+11 more)

### Community 38 - "Module 38"
Cohesion: 0.24
Nodes (21): assertName(), DEP_HINT, describeTable(), listObjects(), listTables(), loadDriver(), lowerKeys(), metaObjects() (+13 more)

### Community 39 - "Module 39"
Cohesion: 0.17
Nodes (20): CAT_ICONS, flashHtml(), historyResult(), historyRow(), mount(), loadCategory(), loadSchema(), openScriptEditor() (+12 more)

### Community 40 - "Module 40"
Cohesion: 0.18
Nodes (18): setUnauthorizedHandler(), demoModules, afterLogin(), bootstrap(), doLogout(), isAdmin(), LEVEL_BADGE, LEVEL_TEXT (+10 more)

### Community 41 - "Module 41"
Cohesion: 0.19
Nodes (18): mount(), fillAdv(), fillProfile(), loadAgent(), loadConfig(), loadRoles(), offFor(), paintAdv() (+10 more)

### Community 42 - "Module 42"
Cohesion: 0.13
Nodes (20): clearTextureAtlas(), _createSelectionElement(), _fireOnCanvasResize(), _fullRefresh(), handleBlur(), handleCharSizeChanged(), handleDevicePixelRatioChange(), handleFocus() (+12 more)

### Community 43 - "Module 43"
Cohesion: 0.22
Nodes (14): setup(), alertWrite(), broadcast(), { BrowserWindow }, runningIds, runTask(), setup(), summary() (+6 more)

### Community 44 - "Module 44"
Cohesion: 0.18
Nodes (12): a(), el(), Fi(), Ga(), gt(), Jo(), Ni(), O (+4 more)

### Community 45 - "Module 45"
Cohesion: 0.14
Nodes (19): c(), d(), forEachDecorationAtCell(), fr(), h(), _innerWrite(), k(), Kn() (+11 more)

### Community 46 - "Module 46"
Cohesion: 0.13
Nodes (11): APPROVAL_V2_TOOLS, DOMAIN, { exec }, fieldValue(), NODE_TOOL_POLICY, nodeOf(), os, OS_LIST (+3 more)

### Community 47 - "Module 47"
Cohesion: 0.22
Nodes (16): clamp(), runTool(), approvalCode(), clone(), CODES, deepFreeze(), excerpt(), formatInvalidArgs() (+8 more)

### Community 48 - "Module 48"
Cohesion: 0.24
Nodes (16): ageOf(), assertArg(), assertResource(), findCluster(), getResources(), kubectl(), overview(), parseOut() (+8 more)

### Community 49 - "Module 49"
Cohesion: 0.13
Nodes (16): dependencies, electron-squirrel-startup@^1.0.1, jimp@^1.6.0, jsqr@^1.4.0, mysql2@^3.24.4, oracledb@^7.0.1, pg@^8.23.0, qrcode@^1.5.4 (+8 more)

### Community 50 - "Module 50"
Cohesion: 0.14
Nodes (16): delegateScrollFromMouseWheelEvent(), onDidScroll(), _onDidScroll(), _onElementScrollPosition(), _onElementScrollSize(), _onElementSize(), _onMouseWheel(), render() (+8 more)

### Community 51 - "Module 51"
Cohesion: 0.17
Nodes (15): applyMappingList(), buildBatch(), createFileWriter(), describeTarget(), detectKeysetCols(), insertStatement(), normalizeValue(), oraBindValue() (+7 more)

### Community 52 - "Module 52"
Cohesion: 0.24
Nodes (13): agentExec(), { BrowserWindow }, closeAll(), decodeChunk(), destroySession(), operator(), push(), reaper (+5 more)

### Community 53 - "Module 53"
Cohesion: 0.15
Nodes (15): addRefreshCallback(), coalesce(), createInstance(), findFirst(), findLast(), findLastMaxBy(), findLastMonotonous(), Fl() (+7 more)

### Community 54 - "Module 54"
Cohesion: 0.13
Nodes (14): clone(), co(), computeLeakingDisposables(), r(), create(), fromArray(), fromCharData(), fromError() (+6 more)

### Community 55 - "Module 55"
Cohesion: 0.35
Nodes (14): accessibleDomains(), accessiblePages(), bindMenuNavigation(), buildBreadcrumb(), buildNav(), canAccess(), domainPages(), escSafe() (+6 more)

### Community 56 - "Module 56"
Cohesion: 0.21
Nodes (14): deleteCells(), fill(), getAsCharData(), getChars(), getCode(), getWidth(), hasContent(), insertCells() (+6 more)

### Community 57 - "Module 57"
Cohesion: 0.31
Nodes (11): broadcast(), decorate(), setup(), broadcast(), { BrowserWindow }, computeNext(), describe(), execute() (+3 more)

### Community 58 - "Module 58"
Cohesion: 0.19
Nodes (13): deleteTask(), getAudit, getAuth, getStore, listRuns(), listTasks(), log(), now() (+5 more)

### Community 59 - "Module 59"
Cohesion: 0.18
Nodes (13): demoAiRoles(), demoFallback(), demoLedgerRows(), demoMetaObjects(), demoQuery(), queryDemoLogs(), validateDemo(), demoAgentCollectors() (+5 more)

### Community 60 - "Module 60"
Cohesion: 0.35
Nodes (11): doWriteback(), getWriteback(), PRIORITY_MAP, publicWriteback(), saveWriteback(), WB_DEFAULTS, wbAlert(), wbFetch() (+3 more)

### Community 61 - "Module 61"
Cohesion: 0.24
Nodes (10): toolSchemas(), chatAgent(), emitText(), parseArgs(), resultForModel(), consumeSteer(), enqueueSteer(), isEnabled() (+2 more)

### Community 62 - "Module 62"
Cohesion: 0.30
Nodes (10): algorithmsFor(), authOptions(), execBatch(), worker(), execOnHost(), fs, LEGACY_ALGORITHMS, loadSsh2() (+2 more)

### Community 63 - "Module 63"
Cohesion: 0.23
Nodes (12): [(ao=Symbol.iterator,lo=Symbol.toStringTag,ao)](), delete(), _flushCleanupDeleted(), _flushCleanupInserted(), _flushDeleted(), _flushInserted(), forEachByKey(), getKeyIterator() (+4 more)

### Community 64 - "Module 64"
Cohesion: 0.17
Nodes (12): charPosAbsolute(), cursorCharAbsolute(), cursorPosition(), hVPosition(), linePosAbsolute(), resetModePrivate(), restoreCursor(), saveCursor() (+4 more)

### Community 65 - "Module 65"
Cohesion: 0.25
Nodes (10): { dialog }, operator(), setup(), closeFile(), findCaptureTool(), followStream(), listInterfaces(), listPackets() (+2 more)

### Community 66 - "Module 66"
Cohesion: 0.25
Nodes (9): checkScope(), describeScope(), SCOPE_KEY, SCOPE_LABEL, AGENT_SECTIONS, agentPromptFor(), build(), execModePrompt() (+1 more)

### Community 67 - "Module 67"
Cohesion: 0.27
Nodes (11): accept(), acceptStandardWheelEvent(), _computeScore(), Ea(), _isAlmostInt(), je(), mo(), ns() (+3 more)

### Community 68 - "Module 68"
Cohesion: 0.33
Nodes (10): addHistory(), forwardToClient(), handleConnect(), handleHttpOnSocket(), headerPairs(), holdForBreakpoint(), logPacket(), proxyStart() (+2 more)

### Community 69 - "Module 69"
Cohesion: 0.20
Nodes (10): Ba(), _handleColorEvent(), _handleSelectionChange(), Hs(), m(), ml(), o(), Oa() (+2 more)

### Community 70 - "Module 70"
Cohesion: 0.27
Nodes (10): delegatePointerDown(), _domNodePointerDown(), Fo(), _onPointerDown(), _pointerDownRelativePosition(), _setDesiredScrollPositionNow(), _sliderOrthogonalPointerPosition(), _sliderPointerDown() (+2 more)

### Community 71 - "Module 71"
Cohesion: 0.25
Nodes (9): _createElement(), _doRefreshDecorations(), _queueRefresh(), _refreshDecorations(), _refreshStyle(), _refreshXPosition(), _renderColorZone(), _renderDecoration() (+1 more)

### Community 72 - "Module 72"
Cohesion: 0.22
Nodes (9): cursorBackward(), cursorDown(), cursorForward(), cursorNextLine(), cursorPrecedingLine(), cursorUp(), hPositionRelative(), _moveCursor() (+1 more)

### Community 73 - "Module 73"
Cohesion: 0.25
Nodes (9): ensureVisibility(), _hide(), _onDragEnd(), _onDragStart(), onmouseleave(), onmouseover(), _reveal(), _scheduleHide() (+1 more)

### Community 74 - "Module 74"
Cohesion: 0.46
Nodes (8): fmtNum(), formatDuration(), mount(), addHistoryRow(), handleEnded(), handleUpdate(), refresh(), renderCard()

### Community 75 - "Module 75"
Cohesion: 0.29
Nodes (8): _alignRowWidth(), _announceCharacters(), _createAccessibilityTreeNode(), _handleBoundaryFocus(), _handleResize(), _refreshRowDimensions(), _refreshRowsDimensions(), _renderRows()

### Community 76 - "Module 76"
Cohesion: 0.29
Nodes (6): { FusesPlugin }, { FuseV1Options, FuseVersion }, @electron-forge/plugin-fuses@^7.6.0, @electron/fuses@^1.8.0, @electron-forge/plugin-fuses, @electron/fuses

### Community 77 - "Module 77"
Cohesion: 0.29
Nodes (7): classOfDbType(), inferType(), paginate(), previewSource(), stripRowNum(), typeCompat(), typeWarningsFor()

### Community 78 - "Module 78"
Cohesion: 0.29
Nodes (7): Aa(), acceptScrollDimensions(), as(), _initAnimation(), _initAnimations(), ka(), La()

### Community 79 - "Module 79"
Cohesion: 0.29
Nodes (7): debug(), error(), _evalLazyOptionalParams(), info(), _log(), trace(), warn()

### Community 81 - "Module 81"
Cohesion: 0.48
Nodes (7): dispatchEvent(), inertia(), newGestureEvent(), onTouchEnd(), onTouchMove(), onTouchStart(), Se()

### Community 82 - "Module 82"
Cohesion: 0.38
Nodes (7): getWindowId(), getZoomFactor(), getZoomLevel(), isFullscreen(), setFullscreen(), setZoomFactor(), setZoomLevel()

### Community 83 - "Module 83"
Cohesion: 0.33
Nodes (6): ssh2@^1.17.0, ssh2, connectSsh(), getSshConn(), loadSsh2(), sshCreateConnection()

### Community 84 - "Module 84"
Cohesion: 0.40
Nodes (6): _addStyle(), _applyMinimumContrast(), createRow(), _getContrastCache(), _isCellInSelection(), qo()

### Community 85 - "Module 85"
Cohesion: 0.33
Nodes (6): getDisposableData(), getRootParent(), getTrackedDisposables(), markAsSingleton(), setParent(), trackDisposable()

### Community 86 - "Module 86"
Cohesion: 0.33
Nodes (6): hook(), oi(), prevStop(), reset(), setupTabStops(), start()

### Community 87 - "Module 87"
Cohesion: 0.40
Nodes (5): scripts, make, package, start, test

### Community 88 - "Module 88"
Cohesion: 0.50
Nodes (5): applyMapping(), formatLocalDate(), normalizeDate(), pad2(), transformValue()

### Community 89 - "Module 89"
Cohesion: 0.50
Nodes (3): createTableCombo(), openPanel(), paint()

### Community 91 - "Module 91"
Cohesion: 0.40
Nodes (5): add(), clearAndLeak(), deleteAndLeak(), value(), vi()

### Community 92 - "Module 92"
Cohesion: 0.40
Nodes (5): _applyVisibilitySetting(), setDomNode(), setShouldBeVisible(), setVisibility(), _updateShouldBeVisible()

### Community 93 - "Module 93"
Cohesion: 0.40
Nodes (5): charAttributes(), _extractColor(), _processSGR0(), _processUnderline(), _updateAttrColor()

### Community 94 - "Module 94"
Cohesion: 0.67
Nodes (3): annotate(), classifyError(), PATTERNS

### Community 95 - "Module 95"
Cohesion: 0.50
Nodes (4): addDecoration(), _addLineToZone(), _lineAdjacentToZone(), _lineIntersectsZone()

### Community 96 - "Module 96"
Cohesion: 0.67
Nodes (4): addLineToLink(), _getEntryIdKey(), registerLink(), _removeMarkerFromLink()

### Community 97 - "Module 97"
Cohesion: 0.67
Nodes (4): cc(), charProperties(), getStringCellWidth(), wcwidth()

### Community 98 - "Module 98"
Cohesion: 0.50
Nodes (4): _refreshCanvasDimensions(), _refreshColorZonePadding(), _refreshDrawConstants(), _refreshDrawHeightConstants()

### Community 99 - "Module 99"
Cohesion: 0.50
Nodes (4): _refreshComputedValues(), setScrollPosition(), setScrollSize(), setVisibleSize()

### Community 100 - "Module 100"
Cohesion: 0.67
Nodes (4): _setDprAndFireIfDiffers(), setWindow(), _setWindowResizeListener(), _updateDpr()

### Community 101 - "Module 101"
Cohesion: 0.50
Nodes (4): setOrReportBgColor(), setOrReportCursorColor(), setOrReportFgColor(), _setOrReportSpecialColor()

### Community 103 - "Module 103"
Cohesion: 0.67
Nodes (3): addListener(), event(), _removeListener()

### Community 104 - "Module 104"
Cohesion: 0.67
Nodes (3): addTarget(), Gn(), ignoreTarget()

### Community 105 - "Module 105"
Cohesion: 0.67
Nodes (3): areSelectionValuesReversed(), finalSelectionEnd(), finalSelectionStart()

### Community 106 - "Module 106"
Cohesion: 0.67
Nodes (3): execute(), Lt(), Nl()

### Community 107 - "Module 107"
Cohesion: 0.67
Nodes (3): getJoinedCharacters(), _getJoinedRanges(), _stringRangesToCellRanges()

### Community 108 - "Module 108"
Cohesion: 0.67
Nodes (3): getPositionOfChildWindowRelativeToAncestorWindow(), getSameOriginWindowChain(), pa()

### Community 109 - "Module 109"
Cohesion: 0.67
Nodes (3): _handleLinkHover(), _handleLinkLeave(), _setCellUnderline()

### Community 110 - "Module 110"
Cohesion: 0.67
Nodes (3): _is(), sendDeviceAttributesPrimary(), sendDeviceAttributesSecondary()

### Community 111 - "Module 111"
Cohesion: 0.67
Nodes (3): _sanitizeAndValidateOption(), sc(), _setupOptions()

### Community 112 - "Module 112"
Cohesion: 0.67
Nodes (3): setIconName(), setTitle(), windowOptions()

## Knowledge Gaps
- **1 isolated node(s):** `RFC-4648`
  These have ≤1 connection - possible missing edges. (Counts symbols only; 652 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **29 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `reportTest()` connect `Module 13` to `Module 54`?**
  _High betweenness centrality (0.252) - this node is a cross-community bridge._
- **Are the 2 inferred relationships involving `constructor()` (e.g. with `e()` and `i()`) actually correct?**
  _`constructor()` has 2 INFERRED edges - model-reasoned connections that need verification._
- **What connects `RFC-4648` to the rest of the system?**
  _1 weakly-connected nodes found - possible missing edges._
- **Should `Agent Runtime Core` be split into smaller, more focused modules?**
  _Cohesion score 0.0070921985815602835 - nodes in this community are weakly interconnected._
- **Why does `s()` connect `Module 54` to `Agent Runtime Core`, `Module 13`, `Module 45`, `Module 53`, `Module 78`, `Module 86`?**
  _High betweenness centrality (0.252) - this node is a cross-community bridge._
- **Are the 2 inferred relationships involving `persist()` (e.g. with `store.js` and `flush()`) actually correct?**
  _`persist()` has 2 INFERRED edges - model-reasoned connections that need verification._
- **Should `Database Operations` be split into smaller, more focused modules?**
  _Cohesion score 0.0643173198482933 - nodes in this community are weakly interconnected._