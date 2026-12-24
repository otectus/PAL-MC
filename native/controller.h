#pragma once
#include <QAbstractListModel>
#include <QElapsedTimer>
#include <QLocalSocket>
#include <QObject>
#include <QPointer>
#include <QProcess>
#include <QQmlEngine>
#include <QQuickView>
#include <QSet>
#include <QSortFilterProxyModel>
#include <QSystemTrayIcon>
#include <QTimer>
#include <QVariantList>
#include <QVariantMap>

class QQuickTextDocument;

class TranscriptModel : public QAbstractListModel {
    Q_OBJECT
public:
    using QAbstractListModel::QAbstractListModel;
    QVariantList rows;
    int rowCount(const QModelIndex &parent = {}) const override { return parent.isValid() ? 0 : rows.size(); }
    QVariant data(const QModelIndex &index, int role) const override {
        return index.isValid() && index.row() < rows.size() && role == Qt::UserRole + 1 ? rows.at(index.row()) : QVariant();
    }
    QHash<int, QByteArray> roleNames() const override { return {{Qt::UserRole + 1, "entry"}}; }
    void reset(QVariantList values) {
        beginResetModel();
        rows = std::move(values);
        endResetModel();
    }
    void upsert(const QVariantMap &message) {
        for (int i = 0; i < rows.size(); ++i) {
            if (rows[i].toMap().value("id") == message.value("id")) {
                rows[i] = message;
                emit dataChanged(index(i), index(i), {Qt::UserRole + 1});
                return;
            }
        }
        const int n = rows.size();
        beginInsertRows({}, n, n);
        rows.append(message);
        endInsertRows();
    }
    void prepend(const QVariantList &older) {
        if (older.isEmpty()) return;
        beginInsertRows({}, 0, older.size() - 1);
        rows = older + rows;
        endInsertRows();
    }
};

inline bool newerMessage(const QVariantMap &incoming, const QVariantMap &existing) {
    return incoming.value("revision").toString().toULongLong() >= existing.value("revision").toString().toULongLong();
}

class TranscriptFilter : public QSortFilterProxyModel {
public:
    explicit TranscriptFilter(bool activity) : m_activity(activity) {}
protected:
    bool filterAcceptsRow(int row, const QModelIndex &parent) const override {
        const auto message = sourceModel()->data(sourceModel()->index(row, 0, parent), Qt::UserRole + 1).toMap();
        return (message.value("role").toString() == "tool") == m_activity;
    }
private:
    bool m_activity;
};

class Controller : public QObject {
    Q_OBJECT
    friend class UiCheck;
    Q_PROPERTY(QVariantMap state READ state NOTIFY stateChanged)
    Q_PROPERTY(QVariantList messages READ messages NOTIFY messagesChanged)
    Q_PROPERTY(QAbstractItemModel* transcript READ transcript CONSTANT)
    Q_PROPERTY(QAbstractItemModel* activity READ activity CONSTANT)
    Q_PROPERTY(int activityCount READ activityCount NOTIFY activityChanged)
    Q_PROPERTY(QVariantMap session READ session NOTIFY stateChanged)
    Q_PROPERTY(QString selectedId READ selectedId WRITE select NOTIFY stateChanged)
    Q_PROPERTY(bool connected READ connected NOTIFY stateChanged)
    Q_PROPERTY(bool brokerUnresponsive READ brokerUnresponsive NOTIFY stateChanged)
    Q_PROPERTY(bool stateAuthoritative READ stateAuthoritative NOTIFY stateChanged)
    Q_PROPERTY(bool stateRecoveryFailed READ stateRecoveryFailed NOTIFY stateChanged)
    Q_PROPERTY(bool overlay READ overlay CONSTANT)
    Q_PROPERTY(QUrl layoutSettingsUrl READ layoutSettingsUrl CONSTANT)
    Q_PROPERTY(QString assetPath READ assetPath CONSTANT)
    Q_PROPERTY(QVariantMap themes READ themes CONSTANT)
    Q_PROPERTY(QVariantMap theme READ theme NOTIFY themeChanged)
    Q_PROPERTY(QString assistantName READ assistantName NOTIFY stateChanged)
    Q_PROPERTY(QString toast READ toast NOTIFY toastChanged)
    Q_PROPERTY(bool hasOlderMessages READ hasOlderMessages NOTIFY messagesChanged)
    Q_PROPERTY(bool showMemoryCitations READ showMemoryCitations NOTIFY citationDisplayChanged)
    Q_PROPERTY(bool autostartEnabled READ autostartEnabled NOTIFY autostartChanged)
public:
    explicit Controller(QString root, QObject *parent = nullptr);
    ~Controller() override;

    QVariantMap state() const { return m_state; }
    QVariantList messages() const { return m_messages; }
    QAbstractItemModel *transcript() { return &m_replies; }
    QAbstractItemModel *activity() { return &m_activity; }
    int activityCount() const { return m_activity.rowCount(); }
    QVariantMap session() const;
    QString selectedId() const { return m_selected; }
    bool connected() const { return m_socket.state() == QLocalSocket::ConnectedState && m_responsive; }
    bool brokerUnresponsive() const { return m_socket.state() == QLocalSocket::ConnectedState && !m_responsive; }
    bool stateAuthoritative() const { return m_stateAuthoritative; }
    bool stateRecoveryFailed() const { return m_stateRecoveryFailed; }
    Q_INVOKABLE void retryStateSync();
    bool overlay() const { return false; }
    QUrl layoutSettingsUrl() const;
    QString assetPath() const;
    QVariantMap themes() const { return m_themes; }
    QVariantMap theme() const { return m_theme; }
    QString assistantName() const;
    QString toast() const { return m_toast; }
    bool hasOlderMessages() const { return m_olderCursor > 0; }
    bool showMemoryCitations() const { return m_state.value("settings").toMap().value("showMemoryCitations").toBool(); }

    Q_INVOKABLE QString displayText(const QString &text, bool showCitations) const;
    Q_INVOKABLE int rpc(const QString &method, const QVariantMap &params = {});
    Q_INVOKABLE void select(const QString &id);
    Q_INVOKABLE void togglePanel();
    Q_INVOKABLE void closePanel();
    Q_INVOKABLE void restorePanel();
    Q_INVOKABLE void expand();
    Q_INVOKABLE void copy(const QString &text);
    Q_INVOKABLE QString clipboardText() const;
    Q_INVOKABLE QVariantMap clipboardContent();
    Q_INVOKABLE void openPath(const QString &path);
    Q_INVOKABLE void openMessageLink(const QString &link, const QString &directory);
    Q_INVOKABLE QString messageCodeAt(QQuickTextDocument *document, int position) const;
    Q_INVOKABLE void highlightCode(QQuickTextDocument *document, const QString &language, int size);
    Q_INVOKABLE QVariantList formatMessage(QQuickTextDocument *document, qreal proseWidth, qreal spacing, qreal headerHeight, qreal lineHeight, qreal tableWidth, int codeSize, bool fromUser);
    Q_INVOKABLE void routeMessageWheel(QObject *viewport);
    Q_INVOKABLE void setPaletteTokens(const QVariantMap &tokens);
    Q_INVOKABLE void playFeedback();
    Q_INVOKABLE QString chooseFolder();
    Q_INVOKABLE QString chooseImage();
    Q_INVOKABLE QString chooseFile();
    Q_INVOKABLE QString saveTextAs(const QString &suggestedName, const QString &text);
    Q_INVOKABLE QString chooseSavePath(const QString &suggestedName);
    Q_INVOKABLE QString chooseWorkflow();
    Q_INVOKABLE QString chooseProviderImportJson();
    Q_INVOKABLE QString chooseJson(const QString &title);
    Q_INVOKABLE void notify(const QString &text);
    Q_INVOKABLE void quit(bool stopTasks = false);
    Q_INVOKABLE bool setAutostart(bool enabled);
    Q_INVOKABLE bool autostartEnabled() const;
    Q_INVOKABLE void attachImage(const QString &path) { emit attachmentRequested(path); }
    Q_INVOKABLE void loadOlderMessages();
    Q_INVOKABLE void copyMessage(const QString &messageId);
    Q_INVOKABLE void copySessionMessage(const QString &sessionId, const QString &messageId, bool hideCitations = false);
    Q_INVOKABLE void openCompletion(const QString &completionId);
    Q_INVOKABLE QVariantMap questionDraft(const QString &approvalId) const { return m_questionDrafts.value(approvalId); }
    Q_INVOKABLE void setQuestionDraft(const QString &approvalId, const QVariantMap &answers);
    Q_INVOKABLE int transcriptRow(const QString &messageId) const;
    Q_INVOKABLE void deferDraft(int afterRequest, const QVariantMap &params);
    Q_INVOKABLE void keepOfflineDraft(const QString &sessionId, const QVariantMap &params);
    Q_INVOKABLE QVariantMap takeOfflineDraft(const QString &sessionId);
    Q_INVOKABLE void setBubbleFocusable(bool focusable);

    void start(bool show, bool toggle = false, const QString &conversationFolder = {});
    void showWorkspaceLocally();
    static bool signalInterface(const QString &runtime, int signal);
    static bool trustedBroker(qintptr descriptor, uint expectedUid);
    static bool privateRuntime(const QString &path);

signals:
    void stateChanged();
    void messagesChanged();
    void conversationMessage(const QVariantMap &message);
    void activityChanged();
    void questionDraftsChanged();
    void toastChanged();
    void citationDisplayChanged();
    void autostartChanged();
    void themeChanged();
    void result(int id, const QVariant &value);
    void terminalEvent(const QVariantMap &event);
    void flushDrafts();
    void attachmentRequested(const QString &path);
    void newConversationRequested(const QString &folder);

private:
    QQmlEngine m_qmlEngine;
    QString m_root, m_selected, m_toast;
    QString m_pendingConversationFolder;
    bool m_expanded = false;
    QLocalSocket m_socket;
    quint64 m_connectionGeneration = 0;
    struct SnapshotCandidate {
        bool active = false;
        quint64 connectionGeneration = 0;
        quint64 candidateId = 0;
        QVariant revision;
        QVariantMap state;
        QSet<QString> pendingFields;
        QHash<QString, QString> fieldBuffers;
        QHash<QString, int> expectedOffsets;
        QHash<int, QString> fieldRequests;
        bool initialSubscribe = false;
    };
    SnapshotCandidate m_candidate;
    quint64 m_nextCandidateId = 0;
    bool m_stateAuthoritative = false;
    bool m_stateRecoveryFailed = false;
    bool m_needsSubscribe = false;
    int m_subscribeRequest = -1;
    int m_stateReloadRequest = -1;
    int m_hydrationRetries = 0;
    QByteArray m_buffer;
    QVariantMap m_state;
    QVariantMap m_themes, m_theme;
    void applyTheme();
    QVariantList m_messages;
    QHash<QString, QVariantMap> m_questionDrafts;
    QHash<int, QVariantMap> m_deferredDrafts;
    QHash<QString, QVariantMap> m_offlineDrafts;
    QHash<int, QVariantMap> m_offlineFlushes;
    QElapsedTimer m_disconnected, m_lastLaunch;
    bool m_pendingToggle = false;
    bool m_bubbleFocusable = false;
    TranscriptModel m_transcript;
    TranscriptFilter m_replies{false}, m_activity{true};
    struct PendingRequest { QString method; qint64 sent = 0; };
    QHash<int, PendingRequest> m_requests;
    QTimer m_liveness;
    QElapsedTimer m_clock, m_lastInbound;
    bool m_responsive = true;
    int m_pingRequest = -1;
    qint64 m_unresponsiveMs = 15000, m_requestDeadlineMs = 30 * 60 * 1000;
    void checkLiveness();
    void endRequests(const QList<int> &ids, const QString &message, const QString &reason);
    int m_sequence = 0;
    int m_messagesRequest = -1, m_olderRequest = -1;
    qint64 m_olderCursor = 0;
    QSet<QString> m_liveMessages;
    struct CopyState {
        quint64 generation = 0;
        quint64 connectionGeneration = 0;
        QString sessionId;
        QString messageId;
        QString revision;
        bool hasRevision = false;
        int expectedOffset = 0;
        int expectedLength = -1;
        bool hideCitations = false;
        QString text;
    };
    quint64 m_copyGeneration = 0;
    QHash<int, CopyState> m_copies;
    QTimer m_retry, m_toastTimer;
    QTimer m_quitStopTimer;
    bool m_stopAndQuit = false;
    QSet<int> m_quitStopRequests;
    QSet<QString> m_quitStopSessions;
    void confirmQuitStop(int request);
    void settleQuitStops();
    void failQuitStop(const QString &message);
    QVariantMap m_attention;
    QQuickView *m_panel = nullptr, *m_bubble = nullptr;
    bool m_compactShowPending = false;
    QSystemTrayIcon *m_tray = nullptr;
    QPointer<QProcess> m_brokerLaunchProcess;
    QTimer m_brokerLaunchTimer;
    quint64 m_brokerLaunchGeneration = 0;
    bool m_brokerLaunchManagedConfirmed = false;
    QPointer<QScreen> m_screen;
    void connectBroker();
    bool managedBroker() const;
    void launchBroker(bool initial);
    void startBrokerServiceStep(quint64 generation, bool afterImport);
    void launchBrokerDirect();
    void cancelBrokerLaunch(bool synchronous);
    void retireProcess(QProcess *process, bool synchronous);
    void flushOfflineDrafts();
    void sendHeldDraft(const QVariantMap &draft);
    void retainDeferredDraft(int request);
    void receive();
    void sendSubscribe();
    void abandonCandidate();
    void stageSnapshot(const QVariantMap &state, bool fromSubscribe);
    void handleStateFieldReply(int id, const QVariantMap &page, bool isError, const QString &errorCode, const QString &errorMessage);
    void recoverHydration(bool initialSubscribe, const QString &errorMessage);
    void commitState(const QVariantMap &state, bool runSubscribeInit);
    void finishSubscribeInit();
    void applyState(const QVariantMap &state);
    Q_SLOT void showCompactWhenReady();
    void reloadMessages();
    void failPendingRequests(const QString &message);
    void positionPanel();
    void floatPanel();
    void syncApprovalBubble();
    void positionApprovalBubble();
    void publishAttention();
    void showWorkspace();
    void showNewConversation(const QString &folder);
    QQuickView *view(const QString &file, bool layer, const QString &title);
    QString runtimePath() const;
    QScreen *activeScreen() const;
    QPoint cursorPosition() const;
};
