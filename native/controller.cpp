#include "controller.h"
#include "activitymodel.h"
#include "citations.h"
#include "placement.h"
#include <LayerShellQt/Window>
#include <QApplication>
#include <QClipboard>
#include <QCursor>
#include <QDesktopServices>
#include <QDir>
#include <QFile>
#include <QFileDialog>
#include <QFileInfo>
#include <QFontMetricsF>
#include <QImage>
#include <QJSValue>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLockFile>
#include <QMenu>
#include <QMimeData>
#include <QPalette>
#include <QQmlContext>
#include <QQuickItem>
#include <QQuickTextDocument>
#include <QRegularExpression>
#include <QSaveFile>
#include <QScreen>
#include <QSettings>
#include <QStandardPaths>
#include <QSysInfo>
#include <QTextBlock>
#include <QTextCursor>
#include <QTextFragment>
#include <QTextTable>
#include <QUuid>
#include <QWheelEvent>
#include <algorithm>
#include <cmath>
#include <qqml.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

static QVariantMap defaultPalPalette() {
    return QVariantMap{
#include "pal-palette.inc"
    };
}

bool Controller::trustedBroker(qintptr descriptor, uint expectedUid) {
    struct ucred peer {};
    socklen_t length = sizeof(peer);
    return descriptor >= 0 && ::getsockopt(int(descriptor), SOL_SOCKET, SO_PEERCRED, &peer, &length) == 0 && length == sizeof(peer) && peer.uid == expectedUid;
}

bool Controller::privateRuntime(const QString &path) {
    const uid_t uid = ::getuid();
    const QString canonical = QFileInfo(path).canonicalFilePath();
    struct stat leaf {};
    if (canonical.isEmpty() || ::lstat(QFile::encodeName(path).constData(), &leaf) != 0 || S_ISLNK(leaf.st_mode) || !S_ISDIR(leaf.st_mode) || leaf.st_uid != uid) {
        return false;
    }
    QString current = canonical;
    while (current != "/" && !current.isEmpty()) {
        const QString parent = QFileInfo(current).path();
        struct stat item {}, container {};
        if (::lstat(QFile::encodeName(current).constData(), &item) != 0 || ::lstat(QFile::encodeName(parent).constData(), &container) != 0) return false;
        if (item.st_uid != 0 && item.st_uid != uid) return false;
        if ((container.st_mode & (S_IWGRP | S_IWOTH)) && !(container.st_mode & S_ISVTX)) return false;
        current = parent;
    }
    return true;
}

static QByteArray hyprQuery(const QByteArray &command) {
    QLocalSocket socket;
    const QString path = qEnvironmentVariable("XDG_RUNTIME_DIR") + "/hypr/" + qEnvironmentVariable("HYPRLAND_INSTANCE_SIGNATURE") + "/.socket.sock";
    socket.connectToServer(path);
    if (!socket.waitForConnected(50)) return {};
    socket.write(command);
    socket.waitForBytesWritten(50);
    QByteArray response;
    while (socket.waitForReadyRead(50)) {
        response += socket.readAll();
        if (socket.state() != QLocalSocket::ConnectedState) break;
    }
    response += socket.readAll();
    return response;
}

static bool hyprLua() {
    static const bool lua = hyprQuery("/eval assert(hl and hl.dsp)").trimmed() == "ok";
    return lua;
}

static void hyprDispatch(const QByteArray &lua, const QByteArray &legacy) {
    hyprQuery(hyprLua() ? "/dispatch " + lua : "/dispatch " + legacy);
}

static void hyprRule(const QByteArray &lua, const QByteArray &legacy) {
    hyprQuery(hyprLua() ? "/eval " + lua : "/keyword " + legacy);
}

Controller::Controller(QString root, QObject *parent) : QObject(parent), m_root(std::move(root)) {
    static const int activityType = qmlRegisterType<ActivityModel>("PAL.Native", 1, 0, "ActivityModel");
    Q_UNUSED(activityType);
    m_replies.setSourceModel(&m_transcript);
    m_activity.setSourceModel(&m_transcript);
    connect(&m_activity, &QAbstractItemModel::rowsInserted, this, &Controller::activityChanged);
    connect(&m_activity, &QAbstractItemModel::rowsRemoved, this, &Controller::activityChanged);
    connect(&m_activity, &QAbstractItemModel::modelReset, this, &Controller::activityChanged);

    m_themes = QVariantMap{{"pal", defaultPalPalette()}};
    applyTheme();
    m_clock.start();

    const auto timing = [](const char *name, qint64 fallback) {
        const qint64 value = qEnvironmentVariableIntValue(name);
        return value > 0 ? value : fallback;
    };
    m_liveness.setInterval(int(timing("PAL_UI_PING_MS", 5000)));
    m_unresponsiveMs = timing("PAL_UI_UNRESPONSIVE_MS", 15000);
    m_requestDeadlineMs = timing("PAL_UI_REQUEST_DEADLINE_MS", 30 * 60 * 1000);

    connect(&m_liveness, &QTimer::timeout, this, &Controller::checkLiveness);
    connect(&m_socket, &QLocalSocket::readyRead, this, &Controller::receive);
    connect(&m_socket, &QLocalSocket::connected, this, [this] {
        m_retry.stop();
        m_buffer.clear();
        if (!trustedBroker(m_socket.socketDescriptor(), ::getuid())) {
            m_socket.abort();
            notify("PAL for Minecraft refused a broker socket owned by another user.");
            m_retry.start(1500);
            return;
        }
        ++m_connectionGeneration;
        m_disconnected.invalidate();
        m_responsive = true;
        m_pingRequest = -1;
        m_lastInbound.start();
        m_liveness.start();
        m_stateAuthoritative = false;
        m_stateRecoveryFailed = false;
        m_hydrationRetries = 0;
        m_needsSubscribe = true;
        abandonCandidate();
        sendSubscribe();
        emit stateChanged();
    });
    connect(&m_socket, &QLocalSocket::disconnected, this, [this] {
        ++m_connectionGeneration;
        abandonCandidate();
        m_subscribeRequest = -1;
        m_stateReloadRequest = -1;
        m_needsSubscribe = false;
        m_buffer.clear();
        m_liveness.stop();
        m_pingRequest = -1;
        m_responsive = true;
        failPendingRequests("Connection lost; the operation outcome was not confirmed.");
        if (!m_disconnected.isValid()) m_disconnected.start();
        syncApprovalBubble();
        emit stateChanged();
        m_retry.start(1500);
    });
    connect(&m_socket, &QLocalSocket::errorOccurred, this, [this](QLocalSocket::LocalSocketError error) {
        if (!m_disconnected.isValid()) m_disconnected.start();
        const bool unavailable = error == QLocalSocket::ServerNotFoundError || error == QLocalSocket::ConnectionRefusedError;
        if (unavailable && m_disconnected.elapsed() >= 6000 && (!m_lastLaunch.isValid() || m_lastLaunch.elapsed() >= 15000)) {
            launchBroker(false);
        }
        m_retry.start(1500);
        emit stateChanged();
    });
    connect(&m_retry, &QTimer::timeout, this, &Controller::connectBroker);
    m_toastTimer.setSingleShot(true);
    connect(&m_toastTimer, &QTimer::timeout, this, [this] {
        m_toast.clear();
        emit toastChanged();
    });
    m_quitStopTimer.setSingleShot(true);
    m_quitStopTimer.setInterval(10000);
    connect(&m_quitStopTimer, &QTimer::timeout, this, [this] {
        failQuitStop("PAL for Minecraft could not confirm that every session stopped. PAL is still open so you can retry or keep watching them.");
    });
    connect(qApp, &QGuiApplication::screenRemoved, this, [this] {
        m_screen = nullptr;
        syncApprovalBubble();
    });
    connect(qApp, &QGuiApplication::screenAdded, this, [this] {
        syncApprovalBubble();
    });
}

Controller::~Controller() {
    m_retry.stop();
    m_toastTimer.stop();
    m_liveness.stop();
    cancelBrokerLaunch(true);
    QObject::disconnect(&m_socket, nullptr, this, nullptr);
    if (m_panel) QObject::disconnect(m_panel, nullptr, this, nullptr);
    if (m_tray) {
        auto *menu = m_tray->contextMenu();
        m_tray->setContextMenu(nullptr);
        delete menu;
    }
    delete m_bubble;
    m_bubble = nullptr;
    delete m_panel;
    m_panel = nullptr;
    m_socket.abort();
}

QString Controller::assetPath() const {
    return QUrl::fromLocalFile(m_root + "/assets/").toString();
}

QString Controller::assistantName() const {
    const auto name = m_state.value("settings").toMap().value("assistantName").toString().trimmed();
    return name.isEmpty() ? QStringLiteral("PAL") : name;
}

QString Controller::runtimePath() const {
    QString override = qEnvironmentVariable("PAL_MC_RUNTIME_DIR");
    if (override.isEmpty()) override = qEnvironmentVariable("PAL_RUNTIME_DIR");
    if (!override.isEmpty()) return QDir(override).absolutePath();
    const QString runtime = qEnvironmentVariable("XDG_RUNTIME_DIR");
    return (runtime.isEmpty() ? QDir::tempPath() + "/pal-mc-" + QString::number(::getuid()) : runtime) + "/pal-mc";
}

bool Controller::managedBroker() const {
    const auto userData = QStandardPaths::writableLocation(QStandardPaths::GenericDataLocation);
    const bool installed = (m_root == "/usr/share/pal-mc" && QFile::exists("/usr/lib/systemd/user/pal-mc-broker.service")) ||
                           (m_root == userData + "/pal-mc" && QFile::exists(userData + "/systemd/user/pal-mc-broker.service"));
    return installed && qEnvironmentVariable("PAL_MC_STATE_DIR").isEmpty() && qEnvironmentVariable("PAL_MC_RUNTIME_DIR").isEmpty() &&
           qEnvironmentVariable("PAL_STATE_DIR").isEmpty() && qEnvironmentVariable("PAL_RUNTIME_DIR").isEmpty();
}

void Controller::retireProcess(QProcess *process, bool synchronous) {
    if (!process) return;
    QObject::disconnect(process, nullptr, this, nullptr);
    if (process->state() == QProcess::NotRunning) {
        if (synchronous) delete process;
        else process->deleteLater();
        return;
    }
    if (synchronous) {
        process->kill();
        process->waitForFinished(500);
        delete process;
        return;
    }
    connect(process, qOverload<int, QProcess::ExitStatus>(&QProcess::finished), process, &QObject::deleteLater);
    connect(process, &QProcess::errorOccurred, process, [process](QProcess::ProcessError error) {
        if (error == QProcess::FailedToStart) process->deleteLater();
    });
    process->kill();
    QTimer::singleShot(1500, process, [p = QPointer<QProcess>(process)] { if (p) p->deleteLater(); });
}

void Controller::launchBrokerDirect() {
    QProcess broker;
    broker.setProgram(QStandardPaths::findExecutable("node"));
    broker.setArguments({m_root + "/broker/main.ts"});
    broker.setStandardOutputFile(QProcess::nullDevice());
    broker.setStandardErrorFile(QProcess::nullDevice());
    broker.startDetached();
}

void Controller::cancelBrokerLaunch(bool synchronous) {
    ++m_brokerLaunchGeneration;
    m_brokerLaunchTimer.stop();
    QObject::disconnect(&m_brokerLaunchTimer, nullptr, this, nullptr);
    if (auto *proc = m_brokerLaunchProcess.data()) {
        m_brokerLaunchProcess = nullptr;
        retireProcess(proc, synchronous);
    }
}

void Controller::startBrokerServiceStep(quint64 generation, bool afterImport) {
    if (generation != m_brokerLaunchGeneration) return;
    const QString systemctl = QStandardPaths::findExecutable("systemctl");
    if (systemctl.isEmpty()) {
        launchBrokerDirect();
        return;
    }
    auto *service = new QProcess(this);
    m_brokerLaunchProcess = service;
    m_brokerLaunchTimer.setSingleShot(true);
    QObject::disconnect(&m_brokerLaunchTimer, nullptr, this, nullptr);
    auto finishStep = [this, service, generation](bool managedOk) {
        if (generation != m_brokerLaunchGeneration || m_brokerLaunchProcess.data() != service) return;
        m_brokerLaunchTimer.stop();
        m_brokerLaunchProcess = nullptr;
        retireProcess(service, false);
        if (managedOk) {
            m_brokerLaunchManagedConfirmed = true;
            return;
        }
        if (!m_brokerLaunchManagedConfirmed) launchBrokerDirect();
    };
    connect(service, qOverload<int, QProcess::ExitStatus>(&QProcess::finished), this, [finishStep](int code, QProcess::ExitStatus status) {
        finishStep(status == QProcess::NormalExit && code == 0);
    });
    connect(service, &QProcess::errorOccurred, this, [finishStep](QProcess::ProcessError error) {
        if (error == QProcess::FailedToStart) finishStep(false);
    });
    connect(&m_brokerLaunchTimer, &QTimer::timeout, this, [finishStep] { finishStep(false); });
    m_brokerLaunchTimer.start(3000);
    Q_UNUSED(afterImport);
    service->start(systemctl, {"--user", "start", "--no-block", "pal-mc-broker.service"});
}

void Controller::launchBroker(bool initial) {
    if (!initial && m_brokerLaunchProcess && m_brokerLaunchProcess->state() != QProcess::NotRunning) return;
    if (!initial && m_brokerLaunchManagedConfirmed && managedBroker()) {
        m_lastLaunch.start();
        cancelBrokerLaunch(false);
        startBrokerServiceStep(m_brokerLaunchGeneration, false);
        return;
    }
    m_lastLaunch.start();
    cancelBrokerLaunch(false);
    const quint64 generation = m_brokerLaunchGeneration;
    if (!managedBroker()) {
        launchBrokerDirect();
        return;
    }
    if (!initial) {
        startBrokerServiceStep(generation, false);
        return;
    }
    const QString systemctl = QStandardPaths::findExecutable("systemctl");
    if (systemctl.isEmpty()) {
        launchBrokerDirect();
        return;
    }
    auto *envProc = new QProcess(this);
    m_brokerLaunchProcess = envProc;
    m_brokerLaunchTimer.setSingleShot(true);
    QObject::disconnect(&m_brokerLaunchTimer, nullptr, this, nullptr);
    auto proceed = [this, envProc, generation] {
        if (generation != m_brokerLaunchGeneration || m_brokerLaunchProcess.data() != envProc) return;
        m_brokerLaunchTimer.stop();
        m_brokerLaunchProcess = nullptr;
        retireProcess(envProc, false);
        startBrokerServiceStep(generation, true);
    };
    connect(envProc, qOverload<int, QProcess::ExitStatus>(&QProcess::finished), this, [proceed](int, QProcess::ExitStatus) { proceed(); });
    connect(envProc, &QProcess::errorOccurred, this, [proceed](QProcess::ProcessError error) {
        if (error == QProcess::FailedToStart) proceed();
    });
    connect(&m_brokerLaunchTimer, &QTimer::timeout, this, proceed);
    m_brokerLaunchTimer.start(2000);
    envProc->start(systemctl, {"--user", "import-environment", "WAYLAND_DISPLAY", "DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"});
}

static QIcon emblemIcon(const QString &root) {
    const QImage emblem(root + "/assets/pal-mc-emblem.png");
    QIcon icon;
    if (!emblem.isNull()) {
        for (const int size : {16, 22, 24, 32, 48, 64, 96, 128, 256}) {
            icon.addPixmap(QPixmap::fromImage(emblem.scaled(size, size, Qt::KeepAspectRatio, Qt::SmoothTransformation)));
        }
    }
    return icon;
}

void Controller::start(bool show, bool toggle, const QString &conversationFolder) {
    m_pendingToggle = toggle;
    m_pendingConversationFolder = conversationFolder;
    launchBroker(true);

    m_tray = new QSystemTrayIcon(emblemIcon(m_root), this);
    m_tray->setToolTip("PAL for Minecraft");
    auto *menu = new QMenu();
    menu->addAction(tr("Open workspace"), this, [this] { expand(); });
    menu->addAction(tr("Toggle compact panel"), this, [this] { togglePanel(); });
    menu->addSeparator();
    auto *pause = menu->addAction(tr("Pause AI actions"), this, [this] {
        rpc("settings.update", {{"paused", !m_state.value("settings").toMap().value("paused").toBool()}});
    });
    pause->setObjectName("trayPause");
    const auto refreshActions = [this, pause] {
        const auto settings = m_state.value("settings").toMap();
        pause->setText(settings.value("paused").toBool() ? tr("Resume AI actions") : tr("Pause AI actions"));
        pause->setEnabled(connected());
    };
    connect(this, &Controller::stateChanged, menu, refreshActions);
    refreshActions();
    menu->addSeparator();
    menu->addAction(tr("Quit and keep sessions running"), this, [this] { quit(false); });
    menu->addAction(tr("Quit and stop sessions"), this, [this] { quit(true); });
    m_tray->setContextMenu(menu);
    m_tray->show();
    connect(m_tray, &QSystemTrayIcon::activated, this, [this](auto reason) {
        if (reason == QSystemTrayIcon::Trigger) expand();
    });

    if (show || !conversationFolder.isEmpty()) {
        QTimer::singleShot(300, this, [this] { showWorkspace(); });
    }
    connectBroker();
}

void Controller::connectBroker() {
    if (m_socket.state() == QLocalSocket::ConnectedState || m_socket.state() == QLocalSocket::ConnectingState) return;
    const auto runtime = runtimePath();
    if (QFileInfo::exists(runtime) && !privateRuntime(runtime)) {
        notify("PAL for Minecraft's runtime directory is not private to you; refusing to connect.");
        m_retry.start(5000);
        return;
    }
    m_socket.abort();
    m_socket.connectToServer(runtime + "/broker.sock");
}

void Controller::checkLiveness() {
    if (m_socket.state() != QLocalSocket::ConnectedState) {
        m_liveness.stop();
        return;
    }
    const auto descriptor = m_socket.socketDescriptor();
    char waiting;
    if (m_socket.bytesAvailable() == 0 && descriptor >= 0 && ::recv(int(descriptor), &waiting, 1, MSG_PEEK | MSG_DONTWAIT) > 0) {
        m_socket.waitForReadyRead(0);
    }
    if (m_socket.bytesAvailable() > 0) receive();
    if (m_socket.state() != QLocalSocket::ConnectedState) {
        m_liveness.stop();
        return;
    }
    const qint64 now = m_clock.elapsed();
    static const QSet<QString> longJobs{"screenshot.capture"};
    QList<int> expired;
    for (auto it = m_requests.cbegin(); it != m_requests.cend(); ++it) {
        if (it.key() != m_pingRequest && !longJobs.contains(it->method) && now - it->sent >= m_requestDeadlineMs) expired << it.key();
    }
    if (!expired.isEmpty()) endRequests(expired, "PAL did not confirm this in time. It may still complete; nothing will be resent.", "deadline");
    if (m_responsive && m_lastInbound.elapsed() >= m_unresponsiveMs) {
        m_responsive = false;
        ++m_connectionGeneration;
        abandonCandidate();
        m_needsSubscribe = true;
        QList<int> pending = m_requests.keys();
        pending.removeAll(m_pingRequest);
        endRequests(pending, "PAL's session broker stopped responding before confirming this. It may still complete; nothing will be resent.", "unresponsive");
        syncApprovalBubble();
        emit stateChanged();
        notify("PAL's session broker is not responding. Your drafts stay here.");
    }
    if (m_pingRequest < 0) {
        m_pingRequest = ++m_sequence;
        m_requests[m_pingRequest] = {QStringLiteral("ping"), now};
        m_socket.write(QJsonDocument(QJsonObject{{"id", m_pingRequest}, {"method", "ping"}, {"params", QJsonObject{}}}).toJson(QJsonDocument::Compact) + '\n');
    }
}

void Controller::endRequests(const QList<int> &ids, const QString &message, const QString &reason) {
    for (const int id : ids) {
        if (!m_requests.remove(id)) continue;
        if (id == m_messagesRequest) {
            m_messagesRequest = -1;
            m_liveMessages.clear();
        }
        if (id == m_olderRequest) m_olderRequest = -1;
        if (id == m_subscribeRequest) {
            m_subscribeRequest = -1;
            m_needsSubscribe = true;
        }
        if (id == m_stateReloadRequest) m_stateReloadRequest = -1;
        if (m_candidate.active && m_candidate.fieldRequests.contains(id)) {
            const bool wasInitial = m_candidate.initialSubscribe;
            abandonCandidate();
            if (wasInitial) m_needsSubscribe = true;
        }
        m_copies.remove(id);
        retainDeferredDraft(id);
        m_offlineFlushes.remove(id);
        if (m_quitStopRequests.contains(id)) failQuitStop("PAL could not confirm that every session stopped. PAL is still open so you can retry or keep watching them.");
        emit result(id, QVariantMap{{"error", message}, {"code", "CONNECTION_LOST"}, {"reason", reason}});
    }
}

void Controller::failPendingRequests(const QString &message) {
    const auto pending = std::exchange(m_requests, {});
    m_messagesRequest = -1;
    m_olderRequest = -1;
    m_subscribeRequest = -1;
    m_stateReloadRequest = -1;
    abandonCandidate();
    m_copies.clear();
    m_liveMessages.clear();
    m_offlineFlushes.clear();
    if (m_stopAndQuit) failQuitStop("PAL could not confirm that every session stopped. PAL is still open so you can retry or keep watching them.");
    for (const int id : m_deferredDrafts.keys()) retainDeferredDraft(id);
    for (auto it = pending.cbegin(); it != pending.cend(); ++it) {
        emit result(it.key(), QVariantMap{{"error", message}, {"code", "CONNECTION_LOST"}});
    }
}

void Controller::reloadMessages() {
    m_liveMessages.clear();
    m_messagesRequest = m_selected.isEmpty() ? -1 : rpc("session.messages", {{"id", m_selected}});
}

void Controller::loadOlderMessages() {
    if (m_olderCursor <= 0 || m_olderRequest >= 0 || m_selected.isEmpty()) return;
    m_olderRequest = rpc("session.messages", {{"id", m_selected}, {"before", m_olderCursor}});
}

void Controller::copyMessage(const QString &messageId) {
    copySessionMessage(m_selected, messageId);
}

void Controller::copySessionMessage(const QString &sessionId, const QString &messageId, bool hideCitations) {
    if (sessionId.isEmpty() || messageId.isEmpty() || !connected()) return;
    const quint64 gen = ++m_copyGeneration;
    const int id = rpc("session.messageText", {{"id", sessionId}, {"messageId", messageId}, {"offset", 0}});
    if (id >= 0) {
        m_copies.insert(id, CopyState{gen, m_connectionGeneration, sessionId, messageId, {}, false, 0, -1, hideCitations, {}});
    }
}

QString Controller::displayText(const QString &text, bool showCitations) const {
    return showCitations ? text : stripMemoryCitations(text);
}

void Controller::openCompletion(const QString &completionId) {
    for (const auto &entry : m_state.value("completions").toList()) {
        const auto completion = entry.toMap();
        if (completion.value("id").toString() != completionId) continue;
        select(completion.value("sessionId").toString());
        restorePanel();
        if (m_panel && m_panel->rootObject()) m_panel->rootObject()->setProperty("page", 0);
        rpc("completion.dismiss", {{"id", completionId}});
        return;
    }
}

static QVariant withoutUndefined(const QVariant &value) {
    if (value.metaType() == QMetaType::fromType<QJSValue>()) return withoutUndefined(value.value<QJSValue>().toVariant());
    if (value.metaType() == QMetaType::fromType<QVariantMap>()) {
        QVariantMap kept;
        const auto map = value.toMap();
        for (auto entry = map.cbegin(); entry != map.cend(); ++entry) {
            if (const auto item = withoutUndefined(entry.value()); item.isValid()) kept.insert(entry.key(), item);
        }
        return kept;
    }
    if (value.metaType() == QMetaType::fromType<QVariantList>()) {
        QVariantList kept;
        for (const auto &entry : value.toList()) kept.append(withoutUndefined(entry));
        return kept;
    }
    return value;
}

int Controller::rpc(const QString &method, const QVariantMap &params) {
    if (!connected()) {
        notify("PAL is reconnecting to its session broker.");
        return -1;
    }
    const int id = ++m_sequence;
    m_requests[id] = {method, m_clock.elapsed()};
    m_socket.write(QJsonDocument(QJsonObject{{"id", id}, {"method", method}, {"params", QJsonObject::fromVariantMap(withoutUndefined(params).toMap())}}).toJson(QJsonDocument::Compact) + '\n');
    return id;
}

static QString normalizeDecimalRevision(const QVariant &value) {
    QString digits;
    if (value.typeId() == QMetaType::QString) digits = value.toString().trimmed();
    else if (value.canConvert<qlonglong>()) digits = QString::number(value.toLongLong());
    else return {};
    if (digits.isEmpty()) return {};
    for (const QChar ch : digits) if (!ch.isDigit()) return {};
    int first = 0;
    while (first + 1 < digits.size() && digits.at(first) == QLatin1Char('0')) ++first;
    return digits.mid(first);
}

static int compareDecimalRevision(const QVariant &a, const QVariant &b) {
    const QString da = normalizeDecimalRevision(a), db = normalizeDecimalRevision(b);
    if (da.isEmpty() || db.isEmpty()) return 0;
    if (da.size() != db.size()) return da.size() < db.size() ? -1 : 1;
    return da.compare(db);
}

static bool strictInt(const QVariant &value, int *out) {
    if (!value.isValid() || value.isNull() || value.typeId() == QMetaType::Bool) return false;
    if (value.typeId() == QMetaType::Double) {
        const double d = value.toDouble();
        if (!std::isfinite(d) || std::floor(d) != d || d < 0 || d > double(INT_MAX)) return false;
        *out = int(d);
        return true;
    }
    bool ok = false;
    const qlonglong n = value.toLongLong(&ok);
    if (!ok || n < 0 || n > INT_MAX) return false;
    *out = int(n);
    return true;
}

void Controller::abandonCandidate() { m_candidate = {}; }

void Controller::sendSubscribe() {
    if (!connected()) return;
    abandonCandidate();
    m_stateReloadRequest = -1;
    m_stateRecoveryFailed = false;
    m_subscribeRequest = rpc("subscribe", {{"role", "ui"}, {"resync", true}});
}

void Controller::retryStateSync() {
    if (!connected()) {
        connectBroker();
        return;
    }
    m_hydrationRetries = 0;
    m_stateRecoveryFailed = false;
    sendSubscribe();
    emit stateChanged();
}

void Controller::stageSnapshot(const QVariantMap &raw, bool fromSubscribe) {
    const bool hasRev = raw.contains("revision") && !normalizeDecimalRevision(raw.value("revision")).isEmpty();
    if (!fromSubscribe && hasRev && m_state.contains("revision") && !normalizeDecimalRevision(m_state.value("revision")).isEmpty()) {
        if (compareDecimalRevision(raw.value("revision"), m_state.value("revision")) <= 0) return;
    }
    if (m_candidate.active && m_candidate.connectionGeneration == m_connectionGeneration && hasRev && m_candidate.revision.isValid() && !normalizeDecimalRevision(m_candidate.revision).isEmpty()) {
        const int cmp = compareDecimalRevision(raw.value("revision"), m_candidate.revision);
        if (cmp < 0) return;
        if (cmp == 0 && !fromSubscribe) return;
    }
    if (raw.isEmpty() || (!raw.contains("sessions") && !raw.contains("hydration") && !raw.contains("revision"))) {
        const bool wasInitial = fromSubscribe || (m_candidate.active && m_candidate.initialSubscribe) || m_needsSubscribe;
        abandonCandidate();
        recoverHydration(wasInitial, QStringLiteral("Received an invalid PAL state snapshot."));
        return;
    }
    const auto hydration = raw.value("hydration").toMap();
    const auto rawFields = hydration.value("fields").toList();
    QStringList fields;
    QSet<QString> uniqueFields;
    for (const auto &entry : rawFields) {
        const QString name = entry.toString();
        if (name.isEmpty() || uniqueFields.contains(name)) {
            const bool wasInitial = fromSubscribe || (m_candidate.active && m_candidate.initialSubscribe) || m_needsSubscribe;
            abandonCandidate();
            recoverHydration(wasInitial, QStringLiteral("Invalid snapshot hydration metadata."));
            return;
        }
        uniqueFields.insert(name);
        fields << name;
    }
    const bool initialSub = fromSubscribe || (m_candidate.active && m_candidate.initialSubscribe) || m_needsSubscribe;
    if (fields.isEmpty()) {
        abandonCandidate();
        m_hydrationRetries = 0;
        commitState(raw, initialSub);
        return;
    }
    abandonCandidate();
    m_candidate.active = true;
    m_candidate.connectionGeneration = m_connectionGeneration;
    m_candidate.candidateId = ++m_nextCandidateId;
    m_candidate.revision = raw.value("revision");
    m_candidate.state = raw;
    m_candidate.initialSubscribe = initialSub;
    for (const QString &field : fields) {
        m_candidate.pendingFields.insert(field);
        m_candidate.fieldBuffers.insert(field, QString());
        m_candidate.expectedOffsets.insert(field, 0);
        const int reqId = rpc("state.field", {{"revision", m_candidate.revision}, {"field", field}, {"offset", 0}});
        if (reqId < 0) {
            abandonCandidate();
            recoverHydration(initialSub, QStringLiteral("Could not request deferred snapshot field."));
            return;
        }
        m_candidate.fieldRequests.insert(reqId, field);
    }
}

void Controller::handleStateFieldReply(int id, const QVariantMap &page, bool isError, const QString &errorCode, const QString &errorMessage) {
    if (!m_candidate.active || m_candidate.connectionGeneration != m_connectionGeneration || !m_candidate.fieldRequests.contains(id)) return;
    const QString expectedField = m_candidate.fieldRequests.take(id);
    const bool wasInitial = m_candidate.initialSubscribe;
    if (isError) {
        abandonCandidate();
        recoverHydration(wasInitial, errorCode == QStringLiteral("REVISION_CONFLICT") ? QStringLiteral("Snapshot changed during hydration.") : errorMessage);
        return;
    }
    int version = -1, offset = -1;
    if (!strictInt(page.value("version"), &version) || version != 1 ||
        !page.contains("revision") || page.value("revision") != m_candidate.revision ||
        page.value("field").toString() != expectedField ||
        !m_candidate.pendingFields.contains(expectedField) ||
        !strictInt(page.value("offset"), &offset) ||
        offset != m_candidate.expectedOffsets.value(expectedField) ||
        !page.contains("text") || page.value("text").typeId() != QMetaType::QString ||
        !page.contains("next")) {
        abandonCandidate();
        recoverHydration(wasInitial, QStringLiteral("Invalid snapshot field page."));
        return;
    }
    const QString text = page.value("text").toString();
    const bool done = page.value("next").isNull();
    int nextOffset = -1;
    if (!done) {
        if (!strictInt(page.value("next"), &nextOffset) || nextOffset <= offset || nextOffset != offset + text.size()) {
            abandonCandidate();
            recoverHydration(wasInitial, QStringLiteral("Non-advancing snapshot field offset."));
            return;
        }
    }
    QString &buffer = m_candidate.fieldBuffers[expectedField];
    if (buffer.size() + text.size() > 64 * 1024 * 1024) {
        abandonCandidate();
        recoverHydration(wasInitial, QStringLiteral("Snapshot field exceeded safety limit."));
        return;
    }
    buffer += text;
    m_candidate.expectedOffsets[expectedField] = buffer.size();
    if (!done) {
        const int nextReq = rpc("state.field", {{"revision", m_candidate.revision}, {"field", expectedField}, {"offset", nextOffset}});
        if (nextReq < 0) {
            abandonCandidate();
            recoverHydration(wasInitial, QStringLiteral("Could not request next snapshot field page."));
            return;
        }
        m_candidate.fieldRequests.insert(nextReq, expectedField);
        return;
    }
    QJsonParseError parseError{};
    const auto doc = QJsonDocument::fromJson(("[" + buffer + "]").toUtf8(), &parseError);
    if (parseError.error != QJsonParseError::NoError || !doc.isArray() || doc.array().size() != 1) {
        abandonCandidate();
        recoverHydration(wasInitial, QStringLiteral("Malformed snapshot field JSON."));
        return;
    }
    m_candidate.state[expectedField] = doc.array().at(0).toVariant();
    m_candidate.fieldBuffers.remove(expectedField);
    m_candidate.expectedOffsets.remove(expectedField);
    m_candidate.pendingFields.remove(expectedField);
    if (m_candidate.pendingFields.isEmpty()) {
        auto complete = std::move(m_candidate.state);
        complete["hydration"] = QVariantMap{{"version", 1}, {"fields", QVariantList{}}};
        const bool runInit = m_candidate.initialSubscribe;
        abandonCandidate();
        m_hydrationRetries = 0;
        commitState(complete, runInit);
    }
}

void Controller::recoverHydration(bool initialSubscribe, const QString &errorMessage) {
    if (initialSubscribe) m_needsSubscribe = true;
    if (connected() && m_hydrationRetries < 3) {
        if (m_subscribeRequest < 0 && m_stateReloadRequest < 0) {
            ++m_hydrationRetries;
            if (initialSubscribe || m_needsSubscribe) sendSubscribe();
            else m_stateReloadRequest = rpc("state", {});
        }
        return;
    }
    if (initialSubscribe || !m_stateAuthoritative) m_stateAuthoritative = false;
    m_stateRecoveryFailed = true;
    emit stateChanged();
    notify(errorMessage.isEmpty() ? QStringLiteral("Could not load complete PAL state. Retry to continue.") : errorMessage + QStringLiteral(" Retry to reload state."));
}

void Controller::commitState(const QVariantMap &state, bool runSubscribeInit) {
    m_stateRecoveryFailed = false;
    applyState(state);
    if (runSubscribeInit) finishSubscribeInit();
}

void Controller::finishSubscribeInit() {
    m_needsSubscribe = false;
    bool present = false;
    for (const auto &s : m_state.value("sessions").toList()) {
        if (s.toMap().value("id").toString() == m_selected) present = true;
    }
    if (!present && !m_selected.isEmpty()) {
        const auto sessions = m_state.value("sessions").toList();
        const auto next = sessions.isEmpty() ? QString() : sessions.first().toMap().value("id").toString();
        m_selected = QStringLiteral("\u0001");
        select(next);
    } else {
        reloadMessages();
    }
    if (m_panel) {
        rpc("ui.panel", {{"owner", "ui"}, {"visible", m_panel->isVisible() && m_panel->visibility() != QWindow::Minimized}});
        publishAttention();
    }
    flushOfflineDrafts();
    if (m_pendingToggle) {
        togglePanel();
    }
    m_pendingToggle = false;
    if (!m_pendingConversationFolder.isEmpty()) {
        const auto folder = m_pendingConversationFolder;
        m_pendingConversationFolder.clear();
        showNewConversation(folder);
    }
}

void Controller::receive() {
    m_buffer += m_socket.read(16 * 1024 * 1024 + 1 - m_buffer.size());
    m_lastInbound.restart();
    if (!m_responsive && m_socket.state() == QLocalSocket::ConnectedState) {
        m_responsive = true;
        m_hydrationRetries = 0;
        m_stateRecoveryFailed = false;
        m_needsSubscribe = true;
        emit stateChanged();
        syncApprovalBubble();
        sendSubscribe();
        notify("PAL's session broker is responding again.");
    }
    int newline;
    while ((newline = m_buffer.indexOf('\n')) >= 0) {
        if (newline > 16 * 1024 * 1024) {
            m_buffer.clear();
            m_socket.abort();
            return;
        }
        auto line = m_buffer.left(newline);
        m_buffer.remove(0, newline + 1);
        auto object = QJsonDocument::fromJson(line).object();
        if (object.contains("id")) {
            const int id = object["id"].toInt();
            if (!m_requests.contains(id)) continue;
            const QString method = m_requests.take(id).method;
            if (id == m_pingRequest) {
                m_pingRequest = -1;
                continue;
            }
            if (id == m_subscribeRequest) m_subscribeRequest = -1;
            if (id == m_stateReloadRequest) m_stateReloadRequest = -1;
            if (m_offlineFlushes.contains(id)) {
                const auto saved = m_offlineFlushes.take(id);
                const auto sessionId = saved.value("id").toString();
                if (!object.contains("error") && m_offlineDrafts.value(sessionId) == saved) m_offlineDrafts.remove(sessionId);
            }
            if (object.contains("error")) {
                const auto error = object["error"].toObject();
                if (id == m_messagesRequest) m_messagesRequest = -1;
                if (id == m_olderRequest) m_olderRequest = -1;
                if (method == "state.field") {
                    handleStateFieldReply(id, {}, true, error["code"].toString(), error["message"].toString());
                    continue;
                }
                if (method == "subscribe" || method == "state") {
                    recoverHydration(method == "subscribe" || m_needsSubscribe, error["message"].toString());
                    continue;
                }
                if (method == "session.messageText" && m_copies.contains(id)) {
                    const auto copy = m_copies.take(id);
                    if (copy.generation == m_copyGeneration && copy.connectionGeneration == m_connectionGeneration) {
                        notify(error["code"].toString() == QStringLiteral("REVISION_CONFLICT")
                                   ? QStringLiteral("Message changed while copying. Copy again.")
                                   : error["message"].toString());
                    }
                    emit result(id, QVariantMap{{"error", error["message"].toString()}, {"code", error["code"].toString()}});
                    continue;
                }
                m_copies.remove(id);
                retainDeferredDraft(id);
                if (m_quitStopRequests.contains(id)) failQuitStop("PAL could not confirm that every session stopped: " + error["message"].toString());
                else notify(error["message"].toString());
                emit result(id, QVariantMap{{"error", error["message"].toString()}, {"code", error["code"].toString()}});
                continue;
            }
            auto value = object["result"].toVariant();
            if (method == "subscribe" || method == "state") {
                stageSnapshot(value.toMap(), method == "subscribe");
            }
            if (method == "state.field") {
                handleStateFieldReply(id, value.toMap(), false, {}, {});
            }
            if (method == "session.hydrate") {
                const auto hydrated = value.toMap().value("session").toMap();
                auto sessions = m_state.value("sessions").toList();
                for (auto &entry : sessions) {
                    auto summary = entry.toMap();
                    if (summary.value("id") == hydrated.value("id") && summary.value("draftRevision") == hydrated.value("draftRevision")) {
                        summary["draft"] = hydrated.value("draft");
                        summary["draftAttachments"] = hydrated.value("draftAttachments");
                        if (summary.value("revision") == hydrated.value("revision")) summary["view"] = hydrated.value("view");
                        summary["draftIncluded"] = true;
                        entry = summary;
                    }
                }
                m_state["sessions"] = sessions;
                emit stateChanged();
            }
            if (method == "session.messages" && id == m_messagesRequest) {
                m_messagesRequest = -1;
                const auto page = value.toMap();
                QVariantList merged = page.value("messages").toList();
                QSet<QString> seen;
                for (auto &entry : merged) {
                    const auto msgId = entry.toMap().value("id").toString();
                    seen.insert(msgId);
                    for (const auto &current : m_messages) {
                        if (current.toMap().value("id").toString() == msgId && m_liveMessages.contains(msgId) && newerMessage(current.toMap(), entry.toMap())) {
                            entry = current;
                        }
                    }
                }
                for (const auto &current : m_messages) {
                    const auto msgId = current.toMap().value("id").toString();
                    if (m_liveMessages.contains(msgId) && !seen.contains(msgId)) merged.append(current);
                }
                m_liveMessages.clear();
                m_olderCursor = page.value("hasMore").toBool() ? page.value("before").toLongLong() : 0;
                m_messages = merged;
                m_transcript.reset(m_messages);
                emit messagesChanged();
            }
            if (method == "session.messages" && id == m_olderRequest) {
                m_olderRequest = -1;
                const auto page = value.toMap();
                QVariantList older;
                for (const auto &entry : page.value("messages").toList()) {
                    bool present = false;
                    for (const auto &current : m_messages) {
                        if (current.toMap().value("id") == entry.toMap().value("id")) present = true;
                    }
                    if (!present) older.append(entry);
                }
                m_olderCursor = page.value("hasMore").toBool() ? page.value("before").toLongLong() : 0;
                m_messages = older + m_messages;
                m_transcript.prepend(older);
                emit messagesChanged();
            }
            if (method == "session.messageText" && m_copies.contains(id)) {
                auto copy = m_copies.take(id);
                const auto chunk = value.toMap();
                if (copy.generation == m_copyGeneration && copy.connectionGeneration == m_connectionGeneration) {
                    int off = -1, len = -1, nextOff = -1;
                    const bool validBase = chunk.value("id").toString() == copy.messageId &&
                                           strictInt(chunk.value("offset"), &off) && off == copy.expectedOffset &&
                                           chunk.contains("text") && chunk.value("text").typeId() == QMetaType::QString &&
                                           strictInt(chunk.value("length"), &len) && len >= 0 &&
                                           (copy.expectedLength < 0 || copy.expectedLength == len);
                    const bool done = !chunk.contains("next") || chunk.value("next").isNull();
                    const QString chunkText = chunk.value("text").toString();
                    const bool hasRev = chunk.contains("revision") && chunk.value("revision").typeId() == QMetaType::QString && !chunk.value("revision").toString().isEmpty();
                    const QString rev = hasRev ? chunk.value("revision").toString() : QString();
                    bool validRev = true;
                    if (hasRev) {
                        if (!copy.hasRevision) {
                            copy.revision = rev;
                            copy.hasRevision = true;
                        } else if (copy.revision != rev) {
                            validRev = false;
                        }
                    } else if (!done || copy.hasRevision) {
                        validRev = false;
                    }
                    bool validNext = false;
                    if (done) validNext = (copy.text.size() + chunkText.size() == len);
                    else validNext = strictInt(chunk.value("next"), &nextOff) && nextOff > off && nextOff == off + chunkText.size() && nextOff < len;
                    if (!validBase || !validRev || !validNext) {
                        notify(!hasRev && !done ? QStringLiteral("Multi-part copy cannot be verified on this older broker.")
                                                : QStringLiteral("Message changed while copying. Copy again."));
                    } else {
                        copy.text += chunkText;
                        copy.expectedLength = len;
                        if (done) {
                            const auto text = copy.hideCitations ? stripMemoryCitations(copy.text) : copy.text;
                            QGuiApplication::clipboard()->setText(text);
                            notify("Copied to clipboard");
                        } else {
                            copy.expectedOffset = nextOff;
                            QVariantMap req{{"id", copy.sessionId}, {"messageId", copy.messageId}, {"offset", nextOff}};
                            if (copy.hasRevision) req["expectedRevision"] = copy.revision;
                            const int next = rpc("session.messageText", req);
                            if (next >= 0) m_copies.insert(next, copy);
                        }
                    }
                }
            }
            if (method == "session.create") select(value.toMap().value("id").toString());
            confirmQuitStop(id);
            emit result(id, value);
            if (m_deferredDrafts.contains(id)) {
                auto draft = m_deferredDrafts.take(id);
                draft["expectedRevision"] = value.toMap().value("draftRevision", "0");
                keepOfflineDraft(draft.value("id").toString(), draft);
                sendHeldDraft(draft);
            }
        } else {
            const QString method = object["method"].toString();
            const auto params = object["params"].toObject().toVariantMap();
            if (method == "state") stageSnapshot(params, false);
            if (method == "resync") {
                reloadMessages();
                emit terminalEvent(QVariantMap{{"kind", "resync"}});
            }
            if (method == "terminal") emit terminalEvent(params);
            if (method == "message") {
                emit conversationMessage(params);
                if (params.value("sessionId").toString() == m_selected) {
                    bool found = false, stale = false;
                    for (auto &m : m_messages) {
                        if (m.toMap().value("id") == params.value("id")) {
                            found = true;
                            if (newerMessage(params, m.toMap())) m = params;
                            else stale = true;
                            break;
                        }
                    }
                    if (m_messagesRequest >= 0) m_liveMessages.insert(params.value("id").toString());
                    if (!found) m_messages.append(params);
                    if (!stale) {
                        m_transcript.upsert(params);
                        emit messagesChanged();
                    }
                }
            }
            if (method == "notice") {
                const auto kind = params.value("kind").toString();
                notify(params.value("text").toString());
                if (m_tray && (kind == "approval" || kind == "error" || !m_state.value("settings").toMap().value("quiet").toBool())) {
                    m_tray->showMessage("PAL for Minecraft", params.value("text").toString(), QSystemTrayIcon::Information, 5000);
                }
            }
            if (method == "ui") {
                const QString command = params.value("command").toString();
                if (command == "expand") showWorkspace();
                if (command == "newConversation") showNewConversation(params.value("cwd").toString());
                if (command == "toggle") togglePanel();
                if (command == "attention") {
                    m_attention[params.value("owner").toString()] = params;
                    m_state["attention"] = m_attention;
                    emit stateChanged();
                }
                if (command == "panel") {
                    auto panels = m_state.value("panels").toMap();
                    panels[params.value("owner").toString()] = params.value("visible");
                    m_state["panels"] = panels;
                    emit stateChanged();
                    syncApprovalBubble();
                }
                if (command == "quit") quit(params.value("stopTasks").toBool());
            }
        }
    }
    if (m_buffer.size() > 16 * 1024 * 1024) {
        m_buffer.clear();
        m_socket.abort();
        return;
    }
    if (m_socket.bytesAvailable() > 0) QMetaObject::invokeMethod(this, [this] { receive(); }, Qt::QueuedConnection);
}

void Controller::applyState(const QVariantMap &state) {
    const auto oldSettings = m_state.value("settings").toMap();
    auto incoming = state;
    auto rows = incoming.value("sessions").toList();
    const auto previousRows = m_state.value("sessions").toList();
    for (auto &row : rows) {
        auto summary = row.toMap();
        if (summary.value("draftIncluded", true).toBool()) continue;
        for (const auto &oldRow : previousRows) {
            const auto old = oldRow.toMap();
            if (old.value("id") == summary.value("id") && old.value("draftRevision") == summary.value("draftRevision") && old.value("draftIncluded", true).toBool()) {
                for (const auto &key : {"draft", "draftAttachments"}) summary[key] = old.value(key);
                if (old.value("revision") == summary.value("revision")) summary["view"] = old.value("view");
                summary["draftIncluded"] = true;
                row = summary;
                break;
            }
        }
    }
    incoming["sessions"] = rows;
    m_state = incoming;
    m_stateAuthoritative = true;

    QSet<QString> pendingQuestions;
    for (const auto &entry : state.value("approvals").toList()) pendingQuestions.insert(entry.toMap().value("id").toString());
    bool draftsChanged = false;
    for (auto it = m_questionDrafts.begin(); it != m_questionDrafts.end();) {
        if (!pendingQuestions.contains(it.key())) {
            it = m_questionDrafts.erase(it);
            draftsChanged = true;
        } else {
            ++it;
        }
    }
    if (draftsChanged) emit questionDraftsChanged();
    m_attention = state.value("attention").toMap();
    if (m_selected.isEmpty() && !state.value("sessions").toList().isEmpty()) {
        select(state.value("sessions").toList().first().toMap().value("id").toString());
    }
    settleQuitStops();
    emit stateChanged();
    if (oldSettings.value("showMemoryCitations").toBool() != showMemoryCitations()) emit citationDisplayChanged();
    syncApprovalBubble();
}

void Controller::playFeedback() { QApplication::beep(); }

void Controller::setPaletteTokens(const QVariantMap &tokens) {
    if (tokens == m_theme || !tokens.contains("background")) return;
    m_theme = tokens;
    applyTheme();
}

void Controller::applyTheme() {
    if (m_theme.isEmpty()) m_theme = m_themes.value("pal").toMap();
    const auto color = [this](const char *token) { return QColor(m_theme.value(QLatin1String(token)).toString()); };
    QPalette palette;
    const std::pair<QPalette::ColorRole, const char *> roles[] = {
        {QPalette::Window, "background"}, {QPalette::WindowText, "text"},
        {QPalette::Base, "raised"}, {QPalette::AlternateBase, "surface"}, {QPalette::Text, "text"},
        {QPalette::Button, "raised"}, {QPalette::ButtonText, "text"}, {QPalette::BrightText, "text"},
        {QPalette::Highlight, "selected"}, {QPalette::HighlightedText, "white"},
        {QPalette::Accent, "accent"}, {QPalette::Link, "accentText"}, {QPalette::LinkVisited, "warm"},
        {QPalette::ToolTipBase, "raised"}, {QPalette::ToolTipText, "text"}, {QPalette::PlaceholderText, "muted"},
        {QPalette::Light, "borderHover"}, {QPalette::Midlight, "border"}, {QPalette::Mid, "line"},
        {QPalette::Dark, "subtle"}, {QPalette::Shadow, "sidebar"},
    };
    for (const auto &[role, token] : roles) palette.setColor(role, color(token));
    for (const auto role : {QPalette::Text, QPalette::WindowText, QPalette::ButtonText}) palette.setColor(QPalette::Disabled, role, color("muted"));
    QApplication::setPalette(palette);

    const QIcon icon = emblemIcon(m_root);
    if (!icon.isNull()) {
        QGuiApplication::setWindowIcon(icon);
        for (QQuickView *view : {m_panel, m_bubble}) {
            if (view) view->setIcon(icon);
        }
    }
    emit themeChanged();
}

QVariantMap Controller::session() const {
    for (const auto &s : m_state.value("sessions").toList()) {
        if (s.toMap().value("id").toString() == m_selected) return s.toMap();
    }
    return {};
}

void Controller::setQuestionDraft(const QString &approvalId, const QVariantMap &answers) {
    bool pending = false;
    for (const auto &entry : m_state.value("approvals").toList()) {
        if (entry.toMap().value("id").toString() == approvalId) {
            pending = true;
            break;
        }
    }
    if (!pending || m_questionDrafts.value(approvalId) == answers) return;
    m_questionDrafts.insert(approvalId, answers);
    emit questionDraftsChanged();
}

int Controller::transcriptRow(const QString &messageId) const {
    for (int row = 0; row < m_replies.rowCount(); ++row) {
        if (m_replies.data(m_replies.index(row, 0), Qt::UserRole + 1).toMap().value("id").toString() == messageId) return row;
    }
    return -1;
}

void Controller::deferDraft(int afterRequest, const QVariantMap &params) {
    if (m_requests.contains(afterRequest)) m_deferredDrafts.insert(afterRequest, params);
}

void Controller::retainDeferredDraft(int request) {
    const auto draft = m_deferredDrafts.take(request);
    if (!draft.isEmpty()) keepOfflineDraft(draft.value("id").toString(), draft);
}

void Controller::select(const QString &id) {
    if (m_selected == id) return;
    m_selected = id;
    m_messages.clear();
    m_olderCursor = 0;
    m_olderRequest = -1;
    m_transcript.reset({});
    emit messagesChanged();
    emit stateChanged();
    if (!id.isEmpty()) rpc("session.hydrate", {{"id", id}});
    reloadMessages();
    publishAttention();
}

QQuickView *Controller::view(const QString &file, bool layer, const QString &title) {
    auto *v = new QQuickView(&m_qmlEngine, nullptr);
    v->setColor(Qt::transparent);
    v->setResizeMode(QQuickView::SizeRootObjectToView);
    v->setTitle(title);
    v->rootContext()->setContextProperty("App", this);
    const bool isApproval = (file == "ApprovalBubble.qml");
    const bool isCompactPanel = (file == "Panel.qml");
    if (layer && qGuiApp->platformName().startsWith("wayland")) {
        auto *shell = LayerShellQt::Window::get(v);
        shell->setScope(isApproval ? "pal-mc-approval" : "pal-mc-panel");
        shell->setLayer(LayerShellQt::Window::LayerOverlay);
        shell->setExclusiveZone(-1);
        shell->setAnchors(LayerShellQt::Window::Anchors(LayerShellQt::Window::AnchorBottom) | LayerShellQt::Window::AnchorRight);
        shell->setKeyboardInteractivity(LayerShellQt::Window::KeyboardInteractivityOnDemand);
        shell->setActivateOnShow(!isApproval);
        shell->setCloseOnDismissed(false);
    } else if (isCompactPanel || isApproval) {
        v->setFlags(Qt::Tool | Qt::FramelessWindowHint | (isApproval ? Qt::WindowDoesNotAcceptFocus : Qt::WindowFlags()));
    }
    if (isCompactPanel) v->setInitialProperties({{"prepareAsynchronously", true}});
    v->setSource(QUrl::fromLocalFile(m_root + "/qml/" + file));
    if (isCompactPanel && v->rootObject()) {
        connect(v->rootObject(), SIGNAL(contentReadyChanged()), this, SLOT(showCompactWhenReady()));
    }
    if (file == "Workspace.qml" || isCompactPanel) {
        connect(v, &QWindow::visibilityChanged, this, [this, v] {
            if (connected()) rpc("ui.panel", {{"owner", "ui"}, {"visible", v->isVisible() && v->visibility() != QWindow::Minimized}});
            publishAttention();
            syncApprovalBubble();
        });
    }
    return v;
}

QPoint Controller::cursorPosition() const {
    const auto o = QJsonDocument::fromJson(hyprQuery("j/cursorpos")).object();
    if (o.contains("x")) return {o["x"].toInt(), o["y"].toInt()};
    return QCursor::pos();
}

QScreen *Controller::activeScreen() const {
    if (m_screen) return m_screen;
    if (auto *screen = qGuiApp->screenAt(cursorPosition())) return screen;
    return qGuiApp->primaryScreen();
}

void Controller::publishAttention() {
    if (!connected()) return;
    rpc("ui.attention", {{"owner", "ui"}, {"sessionId", m_selected}, {"listening", false}});
}

void Controller::togglePanel() {
    if (m_compactShowPending || (m_panel && m_panel->isVisible())) {
        closePanel();
        return;
    }
    if (m_panel && m_expanded) {
        emit flushDrafts();
        delete m_panel;
        m_panel = nullptr;
    }
    m_expanded = false;
    if (!m_panel) m_panel = view("Panel.qml", qGuiApp->platformName().startsWith("wayland"), "PAL for Minecraft Panel");
    m_compactShowPending = true;
    showCompactWhenReady();
}

void Controller::showCompactWhenReady() {
    if (!m_compactShowPending || m_expanded || !m_panel || !m_panel->rootObject() || !m_panel->rootObject()->property("contentReady").toBool()) return;
    m_compactShowPending = false;
    m_screen = activeScreen();
    const QRect area = m_screen ? m_screen->availableGeometry() : QRect(0, 0, 1280, 860);
    const QSize size(std::min(440, std::max(320, area.width() - 32)), std::min(820, std::max(400, area.height() - 32)));
    m_panel->resize(size);
    positionPanel();
    m_panel->show();
    m_panel->requestActivate();
    floatPanel();
    syncApprovalBubble();
}

void Controller::positionPanel() {
    if (!m_panel || m_expanded) return;
    QScreen *screen = activeScreen();
    if (!screen) return;
    m_screen = screen;
    const QRect area = screen->availableGeometry().adjusted(16, 16, -16, -16);
    const QSize size(std::min(440, area.width()), std::min(820, area.height()));
    const bool layer = qGuiApp->platformName().startsWith("wayland");
    m_panel->setScreen(screen);
    if (m_panel->size() != size) m_panel->resize(size);
    if (layer) {
        auto *shell = LayerShellQt::Window::get(m_panel);
        shell->setScreen(screen);
        shell->setDesiredSize(size);
        shell->setMargins({0, 0, 16, 16});
        return;
    }
    m_panel->setPosition(area.right() - size.width() + 1, area.bottom() - size.height() + 1);
}

void Controller::floatPanel() {
    if (!m_panel || m_expanded || !qGuiApp->platformName().startsWith("wayland") || qEnvironmentVariableIsEmpty("HYPRLAND_INSTANCE_SIGNATURE")) return;
    QTimer::singleShot(100, this, [this] {
        if (!m_panel || m_expanded || !m_panel->isVisible()) return;
        hyprDispatch("hl.dsp.window.float({window=\"title:^PAL for Minecraft Panel$\",action=\"set\"})", "setfloating title:^PAL for Minecraft Panel$");
        positionPanel();
    });
}

void Controller::syncApprovalBubble() {
    const bool ownPanel = m_panel && m_panel->isVisible() && m_panel->visibility() != QWindow::Minimized;
    const auto completions = m_state.value("completions").toList();
    const bool hasCompletion = std::any_of(completions.cbegin(), completions.cend(), [](const QVariant &v) { return !v.toMap().value("companion").toBool(); });
    const bool hasApprovals = !m_state.value("approvals").toList().isEmpty();
    const bool show = connected() && !ownPanel && (hasApprovals || hasCompletion);
    if (m_bubble && m_bubble->rootObject()) m_bubble->rootObject()->setProperty("panelOpen", ownPanel);
    if (!show) {
        if (m_bubble) m_bubble->hide();
        return;
    }
    if (!m_bubble) {
        m_bubble = view("ApprovalBubble.qml", qGuiApp->platformName().startsWith("wayland"), "PAL for Minecraft Approval");
        connect(m_bubble, &QWindow::visibilityChanged, this, [this] {
            QTimer::singleShot(0, this, &Controller::syncApprovalBubble);
        });
        if (m_bubble->rootObject()) {
            m_bubble->rootObject()->setProperty("panelOpen", ownPanel);
            connect(m_bubble->rootObject(), &QQuickItem::implicitHeightChanged, this, &Controller::positionApprovalBubble);
        }
    }
    if (!qGuiApp->platformName().startsWith("wayland")) {
        m_bubble->setFlag(Qt::WindowDoesNotAcceptFocus, !m_bubbleFocusable);
    }
    positionApprovalBubble();
    if (!m_bubble->isVisible() || m_bubble->visibility() == QWindow::Minimized) {
        if (qGuiApp->platformName().startsWith("wayland") && !qEnvironmentVariableIsEmpty("HYPRLAND_INSTANCE_SIGNATURE")) {
            hyprRule("hl.window_rule({name=\"pal-mc-approval-bubble\",match={title=\"^PAL for Minecraft Approval$\"},no_initial_focus=true})",
                     "windowrulev2 noinitialfocus,title:^(PAL for Minecraft Approval)$");
        }
        m_bubble->showNormal();
    }
}

void Controller::setBubbleFocusable(bool focusable) {
    if (m_bubbleFocusable == focusable) return;
    m_bubbleFocusable = focusable;
    if (m_bubble && !qGuiApp->platformName().startsWith("wayland")) {
        m_bubble->setFlag(Qt::WindowDoesNotAcceptFocus, !focusable);
    }
}

void Controller::positionApprovalBubble() {
    if (!m_bubble || !m_bubble->rootObject()) return;
    QScreen *screen = activeScreen();
    if (!screen) return;
    m_screen = screen;
    const QRect g = screen->availableGeometry().adjusted(16, 16, -16, -16);
    const int w = std::min(392, g.width());
    const int h = std::max(80, std::min(qRound(m_bubble->rootObject()->implicitHeight()), g.height()));
    m_bubble->setMinimumSize({w, h});
    m_bubble->setMaximumSize({w, h});
    m_bubble->resize(w, h);
    m_bubble->setScreen(screen);
    if (qGuiApp->platformName().startsWith("wayland")) {
        auto *shell = LayerShellQt::Window::get(m_bubble);
        shell->setScreen(screen);
        shell->setDesiredSize({w, h});
        shell->setAnchors(LayerShellQt::Window::Anchors(LayerShellQt::Window::AnchorBottom) | LayerShellQt::Window::AnchorRight);
        shell->setMargins({0, 0, 16, 16});
    } else {
        m_bubble->setPosition(g.right() - w + 1, g.bottom() - h + 1);
    }
}

void Controller::closePanel() {
    m_compactShowPending = false;
    emit flushDrafts();
    if (m_panel) m_panel->hide();
    syncApprovalBubble();
}

void Controller::restorePanel() {
    if (m_compactShowPending) return;
    if (!m_panel) {
        showWorkspace();
        return;
    }
    m_panel->show();
    m_panel->raise();
    m_panel->requestActivate();
    if (!m_expanded) floatPanel();
    syncApprovalBubble();
}

void Controller::expand() {
    emit flushDrafts();
    showWorkspace();
}

void Controller::showWorkspaceLocally() {
    showWorkspace();
}

void Controller::showNewConversation(const QString &folder) {
    showWorkspace();
    emit newConversationRequested(folder);
}

bool Controller::signalInterface(const QString &runtime, int signal) {
    QLockFile lock(runtime + "/ui.lock");
    qint64 pid = 0;
    QString host, application;
    if (!lock.getLockInfo(&pid, &host, &application) || pid <= 1 || pid == QCoreApplication::applicationPid() || host != QSysInfo::machineHostName() || application != "pal-mc") {
        return false;
    }
    const QFileInfo process("/proc/" + QString::number(pid));
    if (!process.exists() || process.ownerId() != ::getuid() || QFileInfo(process.filePath() + "/exe").symLinkTarget() != QFileInfo(QCoreApplication::applicationFilePath()).canonicalFilePath()) {
        return false;
    }
    return ::kill(pid_t(pid), signal) == 0;
}

void Controller::keepOfflineDraft(const QString &sessionId, const QVariantMap &params) {
    if (sessionId.isEmpty()) return;
    auto draft = params;
    draft["id"] = sessionId;
    m_offlineDrafts.insert(sessionId, draft);
}

QVariantMap Controller::takeOfflineDraft(const QString &sessionId) {
    return m_offlineDrafts.take(sessionId);
}

void Controller::sendHeldDraft(const QVariantMap &draft) {
    auto params = draft;
    params.remove("attachments");
    const int request = rpc("session.draft", params);
    if (request >= 0) m_offlineFlushes.insert(request, draft);
}

void Controller::flushOfflineDrafts() {
    const auto sessions = m_state.value("sessions").toList();
    for (auto it = m_offlineDrafts.cbegin(); it != m_offlineDrafts.cend(); ++it) {
        if (std::any_of(m_offlineFlushes.cbegin(), m_offlineFlushes.cend(), [&](const auto &draft) { return draft.value("id").toString() == it.key(); })) continue;
        QVariantMap session;
        for (const auto &entry : sessions) {
            if (entry.toMap().value("id").toString() == it.key()) {
                session = entry.toMap();
                break;
            }
        }
        if (session.isEmpty() || session.value("draftRevision").toString() != it.value().value("expectedRevision").toString()) continue;
        sendHeldDraft(it.value());
    }
}

QUrl Controller::layoutSettingsUrl() const {
    QString directory = qEnvironmentVariable("PAL_MC_STATE_DIR");
    if (directory.isEmpty()) directory = qEnvironmentVariable("PAL_STATE_DIR");
    if (directory.isEmpty()) {
        const auto state = QStandardPaths::writableLocation(QStandardPaths::GenericStateLocation);
        directory = state + "/pal-mc";
    }
    return QUrl::fromLocalFile(directory + "/desktop-layout.ini");
}

void Controller::showWorkspace() {
    m_compactShowPending = false;
    if (m_panel && !m_expanded) {
        emit flushDrafts();
        delete m_panel;
        m_panel = nullptr;
    }
    m_expanded = true;
    if (!m_panel) {
        auto *window = view("Workspace.qml", false, "PAL for Minecraft");
        m_panel = window;
        auto *layout = new QSettings(layoutSettingsUrl().toLocalFile(), QSettings::IniFormat, window);
        const QSize minimum(720, 520);
        const auto limitMinimum = [window, minimum](QScreen *screen) {
            window->setMinimumSize(screen ? minimum.boundedTo(screen->availableSize()) : minimum);
        };
        limitMinimum(window->screen());
        connect(window, &QWindow::screenChanged, window, limitMinimum);
        auto size = layout->value("workspace/size", QSize(1040, 780)).toSize();
        size = size.expandedTo(window->minimumSize());
        if (window->screen()) size = size.boundedTo(window->screen()->availableSize());
        window->resize(size);
        if (layout->value("workspace/maximized", false).toBool()) window->setWindowState(Qt::WindowMaximized);
        auto *saveSize = new QTimer(window);
        saveSize->setInterval(200);
        saveSize->setSingleShot(true);
        const auto rememberSize = [window, layout] {
            if (window->windowState() == Qt::WindowNoState) layout->setValue("workspace/size", window->size());
        };
        connect(window, &QWindow::widthChanged, saveSize, [saveSize] { saveSize->start(); });
        connect(window, &QWindow::heightChanged, saveSize, [saveSize] { saveSize->start(); });
        connect(saveSize, &QTimer::timeout, window, rememberSize);
        connect(window, &QWindow::windowStateChanged, layout, [layout](Qt::WindowState state) {
            if (state == Qt::WindowMaximized || state == Qt::WindowNoState) layout->setValue("workspace/maximized", state == Qt::WindowMaximized);
        });
        connect(window, &QWindow::visibleChanged, this, [this, rememberSize](bool visible) {
            if (!visible) rememberSize();
            syncApprovalBubble();
        });
    }
    m_panel->setVisible(true);
    m_panel->raise();
    m_panel->requestActivate();
    syncApprovalBubble();
}

void Controller::copy(const QString &text) {
    QGuiApplication::clipboard()->setText(text);
    notify("Copied to clipboard");
}

void Controller::openPath(const QString &path) {
    QDesktopServices::openUrl(QUrl::fromLocalFile(path));
}

static void fitTable(QTextTable *table, const QFont &base, qreal available, const QColor &surface, const QColor &border, qreal spacing) {
    static const QRegularExpression space("\\s+");
    auto format = table->format();
    format.setBorderCollapse(true);
    format.setBorder(1);
    format.setBorderBrush(border);
    format.setBackground(surface);
    format.setCellPadding(spacing);
    format.setCellSpacing(0);
    format.setTopMargin(spacing);
    format.setBottomMargin(spacing);
    const int columns = table->columns();
    QList<qreal> least(columns, 0), natural(columns, 0);
    for (int row = 0; row < table->rows(); ++row) {
        for (int column = 0; column < columns; ++column) {
            auto cell = table->cellAt(row, column);
            if (!cell.isValid() || cell.column() != column || cell.columnSpan() != 1) continue;
            for (auto it = cell.begin(); !it.atEnd(); ++it) {
                const auto block = it.currentBlock();
                qreal line = 0;
                for (auto part = block.begin(); !part.atEnd(); ++part) {
                    const auto fragment = part.fragment();
                    if (!fragment.isValid()) continue;
                    const QFontMetricsF metrics(fragment.charFormat().font().resolve(base));
                    line += metrics.horizontalAdvance(fragment.text());
                    for (const auto &word : fragment.text().split(space, Qt::SkipEmptyParts)) {
                        least[column] = std::max(least[column], metrics.horizontalAdvance(word));
                    }
                }
                natural[column] = std::max(natural[column], line);
            }
        }
    }
    const qreal chrome = 2 * (format.cellPadding() + format.border()) + format.cellSpacing() + 2;
    qreal leastSum = 0, naturalSum = 0;
    for (int column = 0; column < columns; ++column) {
        natural[column] = std::max(natural[column], least[column]);
        leastSum += least[column] + chrome;
        naturalSum += natural[column] + chrome;
    }
    QList<QTextLength> widths;
    for (int column = 0; column < columns; ++column) {
        const qreal share = naturalSum <= available ? 1 : leastSum >= available ? 0 : (available - leastSum) / std::max<qreal>(1, naturalSum - leastSum);
        widths << QTextLength(QTextLength::FixedLength, std::ceil(least[column] + (natural[column] - least[column]) * share) + chrome);
    }
    format.setColumnWidthConstraints(widths);
    if (table->format() != format) table->setFormat(format);
}

static bool codeBlock(const QTextBlock &block) {
    if (!block.isValid()) return false;
    const auto format = block.blockFormat();
    return format.hasProperty(QTextFormat::BlockCodeFence) || format.hasProperty(QTextFormat::BlockCodeLanguage);
}

QString Controller::messageCodeAt(QQuickTextDocument *quickDocument, int position) const {
    if (!quickDocument) return {};
    auto block = quickDocument->textDocument()->findBlock(position);
    if (!codeBlock(block)) return {};
    while (codeBlock(block.previous())) block = block.previous();
    QStringList lines;
    while (codeBlock(block)) {
        lines.append(block.text());
        block = block.next();
    }
    return lines.join('\n');
}

class MessageWheelFilter final : public QObject {
public:
    using QObject::QObject;
protected:
    bool eventFilter(QObject *, QEvent *event) override {
        if (event->type() != QEvent::Wheel) return false;
        auto *wheel = static_cast<QWheelEvent *>(event);
        if (wheel->phase() == Qt::ScrollBegin || wheel->phase() == Qt::ScrollEnd) return false;
        const QPoint delta = wheel->pixelDelta().isNull() ? wheel->angleDelta() : wheel->pixelDelta();
        if (std::abs(delta.y()) <= std::abs(delta.x())) return false;
        wheel->ignore();
        return true;
    }
};

void Controller::routeMessageWheel(QObject *viewport) {
    if (viewport) viewport->installEventFilter(new MessageWheelFilter(viewport));
}

// Apply only character formats. Text, source positions and clipboard contents
// remain those of the original QTextDocument, including wrapped long lines.
static void highlightSource(const QTextBlock &block, const QString &language, const QVariantMap &palette, int size) {
    const auto text = block.text();
    if (text.isEmpty()) return;
    auto paint = [&](int offset, int length, const char *role) {
        QTextCursor cursor(block);
        cursor.setPosition(block.position() + offset);
        cursor.setPosition(cursor.position() + length, QTextCursor::KeepAnchor);
        QTextCharFormat style;
        style.setFontFamilies({"JetBrains Mono", "monospace"});
        style.setProperty(QTextFormat::FontPixelSize, size);
        style.setForeground(QColor(palette.value(role).toString()));
        cursor.mergeCharFormat(style);
    };
    if (language.startsWith("diff") || language.startsWith("patch")) {
        paint(0, text.size(), text.startsWith('+') ? "positive" : text.startsWith('-') ? "negative" :
                              text.startsWith("@@") ? "cyan" : "onDark");
        return;
    }
    static const QRegularExpression token(QStringLiteral(
        R"PAL((//.*|#.*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\b(?:true|false|null|None|\d+(?:\.\d+)?)\b)|(\b(?:class|public|private|static|final|new|void|int|boolean|let|const|var|function|def|fn|async|await|return|if|else|for|while|in|of|switch|case|break|import|from|export|package|try|catch|throw|extends|implements|interface|enum|struct|type|this|self|yield|echo|cd|git)\b)|([\w./:-]+(?=\())|(^\s*[\w./-]+))PAL"));
    int start = 0;
    if (text.size() <= 8192) {
        auto matches = token.globalMatch(text);
        while (matches.hasNext()) {
            const auto match = matches.next();
            if (match.capturedStart() > start) paint(start, match.capturedStart()-start, "onDark");
            paint(match.capturedStart(), match.capturedLength(), match.hasCaptured(1) ? "hint" :
                  match.hasCaptured(2) ? "positive" : match.hasCaptured(3) ? "gold" :
                  match.hasCaptured(4) ? "codeKeyword" : "cyan");
            start = match.capturedEnd();
        }
    }
    if (start < text.size()) paint(start, text.size() - start, "onDark");
}

void Controller::highlightCode(QQuickTextDocument *quick, const QString &language, int size) {
    if (!quick) return;
    auto *document = quick->textDocument();
    QTextCursor edit(document);
    edit.beginEditBlock();
    for (auto block = document->begin(); block.isValid(); block = block.next())
        highlightSource(block, language, m_theme, size);
    edit.endEditBlock();
}

QVariantList Controller::formatMessage(QQuickTextDocument *quickDocument, qreal proseWidth, qreal spacing, qreal headerHeight, qreal lineHeight, qreal tableWidth, int codeSize, bool fromUser) {
    if (!quickDocument) return {};
    QVariantList codeHeaders;
    auto *document = quickDocument->textDocument();
    const qreal overflow = proseWidth > 0 && document->textWidth() > proseWidth ? std::floor(document->textWidth() - proseWidth) : 0;
    const auto ink = [this, fromUser](const char *forUser, const char *forReply) {
        return QColor(m_theme.value(QLatin1String(fromUser ? forUser : forReply)).toString());
    };
    const QColor linkColor = ink("userLink", "replyLink");
    const QColor inlineInk = ink("userCode", "replyCode");
    const QColor inlineSurface = ink("userSnippet", "replySnippet");
    QList<QPair<int, int>> links;
    QList<QPair<int, int>> inlineCode;
    QTextCursor edit(document);
    edit.beginEditBlock();
    for (auto block = document->begin(); block.isValid(); block = block.next()) {
        auto format = block.blockFormat();
        const bool code = codeBlock(block);
        const bool inTable = QTextCursor(block).currentTable() != nullptr;
        const bool firstCodeLine = code && !codeBlock(block.previous());
        if (firstCodeLine) {
            codeHeaders.append(QVariantMap{{"position", block.position()}, {"language", format.stringProperty(QTextFormat::BlockCodeLanguage)}});
        }
        if (code && !codeBlock(block.next())) {
            auto header = codeHeaders.last().toMap();
            header.insert("lastLine", block.position());
            codeHeaders.last() = header;
        }
        qreal gap = block == document->begin() || inTable || code || block.textList() ? 0 : spacing;
        if (format.headingLevel() && block != document->begin()) gap = spacing * 2;
        format.setTopMargin(gap + (firstCodeLine ? headerHeight : 0));
        format.setLineHeight(100 * lineHeight, QTextBlockFormat::ProportionalHeight);
        format.setBottomMargin(0);
        if (code) {
            format.setBackground(QColor(m_theme.value("codeSurface").toString()));
            format.setNonBreakableLines(true);
            format.setLeftMargin(spacing);
            format.setRightMargin(spacing);
        } else if (!inTable) {
            format.setRightMargin(overflow);
        }
        if (block.blockFormat() != format) {
            QTextCursor cursor(block);
            cursor.setBlockFormat(format);
        }
        if (code) {
            highlightSource(block, format.stringProperty(QTextFormat::BlockCodeLanguage), m_theme, codeSize);
            continue;
        }
        for (auto it = block.begin(); !it.atEnd(); ++it) {
            const auto fragment = it.fragment();
            const auto style = fragment.charFormat();
            if (!style.isAnchor() && style.fontFixedPitch()) inlineCode.append({fragment.position(),fragment.length()});
            if (style.isAnchor() && !style.anchorHref().isEmpty() && (style.foreground().color() != linkColor || !style.fontUnderline())) {
                links.append({fragment.position(), fragment.length()});
            }
        }
    }
    for (const auto &[position, length] : inlineCode) {
        QTextCursor cursor(document);
        cursor.setPosition(position);
        cursor.setPosition(position+length,QTextCursor::KeepAnchor);
        QTextCharFormat style;
        style.setFontFamilies({"JetBrains Mono","monospace"});
        style.setProperty(QTextFormat::FontPixelSize, codeSize);
        style.setForeground(inlineInk);
        style.setBackground(inlineSurface);
        cursor.mergeCharFormat(style);
    }
    QTextCharFormat link;
    link.setForeground(linkColor);
    link.setFontUnderline(true);
    for (const auto &[position, length] : links) {
        QTextCursor cursor(document);
        cursor.setPosition(position);
        cursor.setPosition(position + length, QTextCursor::KeepAnchor);
        cursor.mergeCharFormat(link);
    }
    if (proseWidth > 0) {
        for (auto *frame : document->rootFrame()->childFrames()) {
            if (auto *table = qobject_cast<QTextTable *>(frame))
                fitTable(table, document->defaultFont(), tableWidth, ink("userBubble", "replyBubble"), ink("userLink", "replyLink"), spacing);
        }
    }
    edit.endEditBlock();
    return codeHeaders;
}

void Controller::openMessageLink(const QString &link, const QString &directory) {
    if (link.startsWith('#')) return;
    const auto url = QUrl::fromLocalFile(QDir(directory).absolutePath() + "/").resolved(QUrl(link));
    const auto scheme = url.scheme().toLower();
    if (url.isValid() && (scheme == "https" || scheme == "http" || scheme == "mailto" || (scheme == "file" && url.isLocalFile()))) {
        QDesktopServices::openUrl(url);
    }
}

QString Controller::clipboardText() const {
    return QGuiApplication::clipboard()->text().left(100000);
}

QVariantMap Controller::clipboardContent() {
    QVariantMap result{{"paths", QVariantList{}}, {"text", QString()}, {"error", QString()}, {"handled", false}};
    const QMimeData *mime = QGuiApplication::clipboard()->mimeData();
    if (!mime) return result;

    QList<QUrl> urls = mime->urls();
    bool hasFilePayload = mime->hasUrls();
    if (urls.isEmpty()) {
        for (const auto &format : {QByteArray("x-special/gnome-copied-files"), QByteArray("application/x-kde4-urilist")}) {
            if (!mime->hasFormat(format)) continue;
            hasFilePayload = true;
            const auto lines = mime->data(format).split('\n');
            for (auto line : lines) {
                line = line.trimmed();
                if (line.isEmpty() || line.startsWith('#') || line == "copy" || line == "cut") continue;
                urls.append(QUrl::fromEncoded(line));
            }
            if (!urls.isEmpty()) break;
        }
    }
    const bool localFiles = !urls.isEmpty() && std::all_of(urls.cbegin(), urls.cend(), [](const QUrl &url) {
        return url.isValid() && url.isLocalFile() && (url.host().isEmpty() || url.host().compare("localhost", Qt::CaseInsensitive) == 0);
    });
    if (hasFilePayload && (!mime->hasImage() || localFiles)) {
        result["handled"] = true;
        if (urls.isEmpty()) {
            result["error"] = "The copied file list is empty or unavailable.";
            return result;
        }
        QVariantList paths;
        QSet<QString> seen;
        for (const auto &url : urls) {
            if (!url.isValid() || !url.isLocalFile() || (!url.host().isEmpty() && url.host().compare("localhost", Qt::CaseInsensitive) != 0)) {
                result["error"] = "Only local files can be pasted into a chat.";
                return result;
            }
            const QFileInfo info(url.toLocalFile());
            const QString path = info.canonicalFilePath();
            if (path.isEmpty() || !info.exists()) {
                result["error"] = "A copied file is no longer available.";
                return result;
            }
            if (!info.isFile()) {
                result["error"] = "Only files can be pasted into a chat.";
                return result;
            }
            if (!info.isReadable()) {
                result["error"] = "A copied file cannot be read.";
                return result;
            }
            if (path.size() > 4096) {
                result["error"] = "A copied file path is too long.";
                return result;
            }
            if (!seen.contains(path)) {
                seen.insert(path);
                paths.append(path);
            }
            if (paths.size() > 8) {
                result["error"] = "Paste up to eight files at a time.";
                return result;
            }
        }
        result["paths"] = paths;
        return result;
    }

    if (mime->hasImage()) {
        result["handled"] = true;
        const QImage image = qvariant_cast<QImage>(mime->imageData());
        if (image.isNull()) {
            result["error"] = "The clipboard image could not be read.";
            return result;
        }
        if (qint64(image.width()) * qint64(image.height()) > 40000000) {
            result["error"] = "The clipboard image is too large to attach.";
            return result;
        }
        const QString runtime = runtimePath();
        if (!QFileInfo(runtime).isDir() || !privateRuntime(runtime)) {
            result["error"] = "PAL's private runtime directory is unavailable.";
            return result;
        }
        const QString directory = runtime + "/clipboard";
        if (!QDir().mkpath(directory) || !QFile::setPermissions(directory, QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner)) {
            result["error"] = "PAL could not prepare the clipboard image.";
            return result;
        }
        const QString path = directory + "/" + QUuid::createUuid().toString(QUuid::WithoutBraces) + ".png";
        QSaveFile file(path);
        file.setDirectWriteFallback(false);
        if (!file.open(QIODevice::WriteOnly) || !file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner) || !image.save(&file, "PNG") || !file.commit()) {
            file.cancelWriting();
            result["error"] = "PAL could not save the clipboard image.";
            return result;
        }
        QFile::setPermissions(path, QFileDevice::ReadOwner | QFileDevice::WriteOwner);
        if (QFileInfo(path).size() > 20 * 1024 * 1024) {
            QFile::remove(path);
            result["error"] = "The clipboard image is larger than 20 MiB.";
            return result;
        }
        result["paths"] = QVariantList{path};
        QTimer::singleShot(5 * 60 * 1000, this, [path] { QFile::remove(path); });
        return result;
    }

    result["text"] = mime->text().left(100000);
    return result;
}

QString Controller::chooseFolder() { return QFileDialog::getExistingDirectory(nullptr, "Choose a folder", QDir::homePath()); }
QString Controller::chooseImage() { return QFileDialog::getOpenFileName(nullptr, "Attach an image", QDir::homePath(), "Images (*.png *.jpg *.jpeg *.webp)"); }
QString Controller::chooseFile() { return QFileDialog::getOpenFileName(nullptr, "Open a local file", QDir::homePath()); }
QString Controller::chooseSavePath(const QString &suggestedName) {
    const QString name = QFileInfo(suggestedName).fileName().isEmpty() ? QStringLiteral("export") : QFileInfo(suggestedName).fileName();
    return QFileDialog::getSaveFileName(nullptr, "Save a copy", QDir::home().filePath(name));
}
QString Controller::chooseWorkflow() { return QFileDialog::getOpenFileName(nullptr, "Import a ComfyUI workflow (Export (API))", QDir::homePath(), "ComfyUI API workflow (*.json)"); }
QString Controller::chooseProviderImportJson() { return chooseJson("Preview provider accounts from PyGPT"); }
QString Controller::chooseJson(const QString &title) {
    const auto path = QFileDialog::getOpenFileName(nullptr, title, QDir::homePath(), "JSON (*.json);;All files (*)");
    if (path.isEmpty()) return {};
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        notify("PAL could not open " + QFileInfo(path).fileName() + ".");
        return {};
    }
    const auto value = file.read(2 * 1024 * 1024 + 1);
    if (value.size() > 2 * 1024 * 1024) {
        notify("Choose a JSON file of 2 MB or less.");
        return {};
    }
    return QString::fromUtf8(value);
}

QString Controller::saveTextAs(const QString &suggestedName, const QString &text) {
    const auto filter = suggestedName.endsWith(".json") ? QStringLiteral("PAL package (*.json)")
                      : suggestedName.endsWith(".md")   ? QStringLiteral("Markdown (*.md);;Text (*.txt)")
                                                        : QStringLiteral("Text (*.txt);;Markdown (*.md)");
    const auto path = QFileDialog::getSaveFileName(nullptr, "Save a copy", QDir::home().filePath(suggestedName), filter);
    if (path.isEmpty()) return {};
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly) || file.write(text.toUtf8()) < 0 || !file.commit()) {
        notify("Could not save " + QFileInfo(path).fileName() + ": " + file.errorString());
        return {};
    }
    return path;
}

void Controller::notify(const QString &text) {
    m_toast = text;
    emit toastChanged();
    m_toastTimer.start(8000);
}

void Controller::confirmQuitStop(int request) {
    if (!m_quitStopRequests.remove(request)) return;
    settleQuitStops();
}

void Controller::settleQuitStops() {
    if (!m_stopAndQuit || !m_stateAuthoritative) return;
    if (!m_quitStopRequests.isEmpty()) return;
    static const QSet<QString> active{QStringLiteral("starting"), QStringLiteral("working"), QStringLiteral("waiting"), QStringLiteral("stopping")};
    for (auto it = m_quitStopSessions.begin(); it != m_quitStopSessions.end();) {
        bool stillActive = false;
        for (const auto &entry : m_state.value("sessions").toList()) {
            const auto session = entry.toMap();
            if (session.value("id").toString() == *it) {
                stillActive = active.contains(session.value("status").toString());
                break;
            }
        }
        if (stillActive) ++it;
        else it = m_quitStopSessions.erase(it);
    }
    if (!m_quitStopSessions.isEmpty()) return;
    m_quitStopTimer.stop();
    QCoreApplication::quit();
}

void Controller::failQuitStop(const QString &message) {
    if (!m_stopAndQuit) return;
    m_stopAndQuit = false;
    m_quitStopRequests.clear();
    m_quitStopSessions.clear();
    m_quitStopTimer.stop();
    notify(message);
}

void Controller::quit(bool stopTasks) {
    emit flushDrafts();
    if (!stopTasks) {
        QCoreApplication::quit();
        return;
    }
    if (m_stopAndQuit) return;
    if (!connected()) {
        notify("PAL could not confirm that every session stopped while reconnecting. PAL is still open so you can retry.");
        return;
    }
    if (!m_stateAuthoritative) {
        notify("PAL is still loading current session state. Retry once state is ready.");
        return;
    }
    static const QSet<QString> active{QStringLiteral("starting"), QStringLiteral("working"), QStringLiteral("waiting"), QStringLiteral("stopping")};
    QStringList activeSessions;
    for (const auto &entry : m_state.value("sessions").toList()) {
        const auto session = entry.toMap();
        if (!active.contains(session.value("status").toString())) continue;
        activeSessions << session.value("id").toString();
    }
    if (activeSessions.isEmpty()) {
        QCoreApplication::quit();
        return;
    }
    m_stopAndQuit = true;
    for (const auto &id : activeSessions) {
        const int request = rpc("session.stop", {{"id", id}});
        if (request < 0) {
            failQuitStop("PAL could not confirm that every session stopped. PAL is still open so you can retry.");
            return;
        }
        m_quitStopRequests.insert(request);
        m_quitStopSessions.insert(id);
    }
    if (m_quitStopRequests.isEmpty()) {
        QCoreApplication::quit();
        return;
    }
    m_socket.flush();
    m_quitStopTimer.start();
}

bool Controller::autostartEnabled() const {
    const auto directory = QStandardPaths::writableLocation(QStandardPaths::ConfigLocation) + "/autostart/";
    return QFile::exists(directory + "io.github.otectus.PALForMC.desktop");
}

static QString desktopExecArgument(QString value) {
    if (value.contains('\n') || value.contains('\r')) return {};
    value.replace("\\", "\\\\").replace("\"", "\\\"").replace("`", "\\`").replace("$", "\\$").replace("%", "%%");
    value.replace("\\", "\\\\");
    return "\"" + value + "\"";
}

bool Controller::setAutostart(bool enabled) {
    const QString dir = QStandardPaths::writableLocation(QStandardPaths::ConfigLocation) + "/autostart";
    const QString path = dir + "/io.github.otectus.PALForMC.desktop";
    if (!enabled) {
        const bool removed = !QFile::exists(path) || QFile::remove(path);
        if (removed) {
            emit autostartChanged();
            return true;
        }
        notify("Could not remove login startup");
        return false;
    }
    if (!QDir().mkpath(dir)) {
        notify("Could not create login startup directory");
        return false;
    }
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly)) {
        notify("Could not update login startup");
        return false;
    }
    const auto program = QCoreApplication::applicationFilePath(), root = desktopExecArgument(m_root);
    auto executable = desktopExecArgument(program);
    if (executable.isEmpty() || root.isEmpty()) {
        notify("Login startup path cannot contain a newline");
        return false;
    }
    if (program.contains('%') || program.contains('=')) {
        executable = "/bin/sh -c " + desktopExecArgument("exec \"$@\"") + " pal-mc " + executable;
    }
    const QString entry = QString("[Desktop Entry]\nType=Application\nName=PAL for Minecraft\nExec=%1 --root %2\nIcon=pal-mc\nTerminal=false\n").arg(executable, root);
    if (file.write(entry.toUtf8()) != entry.toUtf8().size() || !file.commit()) {
        notify("Could not update login startup");
        return false;
    }
    emit autostartChanged();
    return true;
}
