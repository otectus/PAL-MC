#include "../native/controller.h"
#include "../native/activitymodel.h"
#include "../native/citations.h"
#include <QApplication>
#include <QClipboard>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QImage>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLockFile>
#include <QMenu>
#include <QPointer>
#include <QProcess>
#include <QQuickItem>
#include <QQuickWindow>
#include <QScopeGuard>
#include <QSettings>
#include <QSystemTrayIcon>
#include <QTemporaryDir>
#include <QtTest>
#include <functional>
#include <memory>

class UiCheck : public QObject {
    Q_OBJECT
    QTemporaryDir data;
    QProcess ollamaFixture;
    std::unique_ptr<Controller> app;
    QPointer<QQuickWindow> window;

    QQuickItem *item(const QString &name, QQuickWindow *target = nullptr) {
        QQuickWindow *w = target ? target : window.data();
        if (!w) return nullptr;
        std::function<QQuickItem *(QQuickItem *)> find = [&](QQuickItem *root) -> QQuickItem * {
            if (!root->isVisible()) return nullptr;
            if (root->objectName() == name) return root;
            for (auto *child : root->childItems()) {
                if (auto *match = find(child)) return match;
            }
            return nullptr;
        };
        return find(w->contentItem());
    }

    void settle(QQuickItem *control) {
        QList<QQuickItem *> chain;
        for (auto *parent = control; parent; parent = parent->parentItem()) chain.prepend(parent);
        for (int pass = 0; pass < 2; ++pass) {
            for (auto *parent : chain) parent->ensurePolished();
        }
    }

    bool scrollTo(const QString &name) {
        QElapsedTimer deadline;
        deadline.start();
        do {
            auto *control = item(name);
            if (!control) {
                QTest::qWait(30);
                continue;
            }
            settle(control);
            const QPointF local(control->width() / 2, control->height() / 2);
            bool scrolled = false, clipped = false;
            for (auto *parent = control->parentItem(); parent; parent = parent->parentItem()) {
                if (parent->clip() && !parent->boundingRect().contains(control->mapToItem(parent, local))) clipped = true;
                if (!parent->property("contentY").isValid()) continue;
                const qreal height = parent->height(), extent = parent->property("contentHeight").toDouble();
                const qreal y = control->mapToItem(parent, local).y();
                if (extent <= height || (y >= 0 && y < height)) continue;
                const qreal origin = parent->property("originY").toDouble(), before = parent->property("contentY").toDouble();
                const qreal next = std::clamp(before + y - height / 2, origin, origin + extent - height);
                if (std::abs(next - before) > 0.5) {
                    parent->setProperty("contentY", next);
                    scrolled = true;
                    break;
                }
            }
            const QPointF center = control->mapToScene(local);
            if (!scrolled && !clipped && QRect(QPoint(), window->size()).contains(center.toPoint())) return true;
            QTest::qWait(30);
        } while (deadline.elapsed() < 3000);
        QTest::qFail(qPrintable("Missing or unreachable control: " + name), __FILE__, __LINE__);
        return false;
    }

    void click(const QString &name) {
        if (!scrollTo(name)) return;
        auto *control = item(name);
        QVERIFY2(control, qPrintable(name));
        const QPoint center = control->mapToScene(QPointF(control->width() / 2, control->height() / 2)).toPoint();
        QTest::mouseClick(window, Qt::LeftButton, Qt::NoModifier, center);
        QTest::qWait(120);
    }

    QQuickWindow *titled(const QString &title) {
        for (auto *w : qGuiApp->allWindows()) {
            if (w->title() == title && w->isVisible()) return qobject_cast<QQuickWindow *>(w);
        }
        return nullptr;
    }

    QVariantMap call(const QString &method, const QVariantMap &params = {}, int timeout = 8000) {
        QVariant value;
        bool done = false;
        const int id = app->rpc(method, params);
        if (id < 0) return QVariantMap{{"error", "Broker disconnected: " + method}};
        const auto connection = connect(app.get(), &Controller::result, this, [&](int result, const QVariant &v) {
            if (result == id) {
                value = v;
                done = true;
            }
        });
        QElapsedTimer clock;
        clock.start();
        while (!done && clock.elapsed() < timeout) QTest::qWait(20);
        disconnect(connection);
        return done ? value.toMap() : QVariantMap{{"error", "Timeout for " + method}};
    }

    QString createSession(const QString &provider, const QString &title, const QString &model = {}) {
        QVariantMap params{{"provider", provider}, {"title", title}, {"cwd", data.path()}};
        if (!model.isEmpty()) params["model"] = model;
        const auto res = call("session.create", params);
        return res.value("id").toString();
    }

    void restoreWorkspace() {
        window = nullptr;
        app->expand();
        QElapsedTimer clock;
        clock.start();
        while (!(window = titled("PAL for Minecraft")) && clock.elapsed() < 8000) QTest::qWait(20);
        QVERIFY(window);
        QTest::qWait(150);
    }

    void openCornerCompletion(const QString &id, bool failed) {
        QQuickWindow *bubble = nullptr;
        QTRY_VERIFY_WITH_TIMEOUT((bubble = titled("PAL for Minecraft Approval")) != nullptr, 10000);
        QTRY_COMPARE(app->state().value("completions").toList().value(0).toMap().value("sessionId").toString(), id);
        if (failed) QTRY_VERIFY(item("completionFailedBadge", bubble));
        // Layer-shell acknowledges a new size asynchronously. The button can
        // already have its final coordinates while the window is still 80 px tall.
        QPoint center;
        QTRY_VERIFY(([&] {
            auto *button = item("completionOpen", bubble);
            if (!button || !bubble->isExposed()) return false;
            settle(button);
            center = button->mapToScene(button->boundingRect().center()).toPoint();
            return button->width() > 0 && button->height() > 0 && QRect(QPoint(), bubble->size()).contains(center);
        })());
        QTest::mouseClick(bubble, Qt::LeftButton, Qt::NoModifier, center);
        QTRY_VERIFY_WITH_TIMEOUT(window->isVisible(), 5000);
        QTRY_VERIFY(!bubble->isVisible());
        QTRY_COMPARE(app->selectedId(), id);
    }

private slots:
    void init() {
        if (app && !window) restoreWorkspace();
    }

    void initTestCase() {
        qunsetenv("NODE_OPTIONS");
        qunsetenv("PAL_MEMORY_CREDENTIALS_FILE");
        qunsetenv("PAL_QDRANT_API_KEY");
        qputenv("PAL_QDRANT_URL", "http://127.0.0.1:9");
        if (qGuiApp->platformName() == "offscreen") qunsetenv("HYPRLAND_INSTANCE_SIGNATURE");
        ollamaFixture.start("node", {QString(PAL_SOURCE_DIR) + "/tests/fixtures/ui-ollama.mjs"});
        QVERIFY(ollamaFixture.waitForStarted(3000));
        QVERIFY(ollamaFixture.waitForReadyRead(3000));
        qputenv("PAL_OLLAMA_HOST", ollamaFixture.readAllStandardOutput().trimmed());
        qputenv("PAL_MC_STATE_DIR", (data.path() + "/state").toUtf8());
        qputenv("PAL_MC_RUNTIME_DIR", (data.path() + "/runtime").toUtf8());
        qputenv("PAL_STATE_DIR", (data.path() + "/state").toUtf8());
        qputenv("PAL_RUNTIME_DIR", (data.path() + "/runtime").toUtf8());
        qputenv("PAL_FIXTURE_CWD",data.path().toUtf8());
        qputenv("PAL_CODEX_BIN", QByteArray(PAL_SOURCE_DIR) + "/tests/fixtures/ui-codex.mjs");
        if (qEnvironmentVariableIsSet("PAL_SCREENSHOTS_DIR")) {
            const auto tools = data.filePath("desktop-fixtures");
            QVERIFY(QDir().mkpath(tools));
            const QMap<QString, QByteArray> commands{
                {"hyprctl", R"(echo '[{"address":"0x1","title":"Build output","class":"Terminal","workspace":{"id":1}},{"address":"0x2","title":"Project files","class":"Files","workspace":{"id":2}}]')"},
                {"wpctl", "echo 'Volume: 0.72'"},
                {"busctl", R"(case "$*" in
                    *ListNames*) echo '{"data":[["org.mpris.MediaPlayer2.Fixture"]]}' ;;
                    *GetAll*) echo '{"data":[{"CanControl":{"data":true},"PlaybackStatus":{"data":"Paused"},"CanPlay":{"data":true},"CanGoNext":{"data":true},"CanGoPrevious":{"data":true}}]}' ;;
                    *Identity*) echo '{"data":"Music"}' ;;
                    *) exit 1 ;;
                esac)"}
            };
            for (auto it = commands.begin(); it != commands.end(); ++it) {
                QFile file(tools + "/" + it.key());
                QVERIFY(file.open(QFile::WriteOnly));
                file.write("#!/bin/sh\n" + it.value() + "\n");
                file.close();
                QVERIFY(file.setPermissions(QFile::ReadOwner | QFile::ExeOwner));
            }
            qputenv("PATH", tools.toUtf8() + ":" + qgetenv("PATH"));
        }
        qApp->setQuitOnLastWindowClosed(false);
        app = std::make_unique<Controller>(PAL_SOURCE_DIR);
        app->start(false);
        QTRY_VERIFY_WITH_TIMEOUT(app->connected(), 10000);
        app->rpc("settings.update", {{"onboarding", false}});
        app->expand();
        QTRY_VERIFY_WITH_TIMEOUT((window = titled("PAL for Minecraft")) != nullptr, 5000);
        QTRY_VERIFY(window->isVisible());
        QTest::qWait(300);
    }

    void isolatedStateAndLayoutPaths() {
        const auto layoutPath = app->layoutSettingsUrl().toLocalFile();
        QVERIFY(layoutPath.startsWith(data.path() + "/state/"));
        QVERIFY(!layoutPath.contains("/.local/state/pal/"));
        QVERIFY(!layoutPath.contains("/.local/state/cere/"));
        QVERIFY(QFileInfo::exists(data.path() + "/runtime/broker.sock"));
        QTRY_VERIFY(item("workspaceScene"));
        QTRY_COMPARE(item("workspaceScene")->property("mode").toString(), QString("Landscape"));
    }

    void onboardingCommitsAfterAcknowledgement() {
        QVERIFY(!call("settings.update", {{"onboarding", true}}).contains("error"));
        QTRY_VERIFY(item("welcomeDone"));
        QTRY_VERIFY(item("welcomeAutostart")->hasActiveFocus());
        QTest::keyClick(window, Qt::Key_Tab);
        QTRY_VERIFY(item("welcomeDone")->hasActiveFocus());
        QTest::keyClick(window, Qt::Key_Space);
        QTRY_VERIFY(!app->state().value("settings").toMap().value("onboarding").toBool());
        QTRY_VERIFY(!item("welcomeDone"));
    }

    void trayActionsReflectSettings() {
        auto *tray = app->findChild<QSystemTrayIcon *>();
        QVERIFY(tray && tray->contextMenu());
        QCOMPARE(tray->toolTip(), QString("PAL for Minecraft"));
        const auto icon = tray->icon();
        QVERIFY(!icon.isNull());
        for (const int size : {16, 24, 32, 48, 64, 128}) {
            QVERIFY(icon.availableSizes().contains(QSize(size, size)));
        }
        auto *pause = tray->contextMenu()->findChild<QAction *>("trayPause");
        QVERIFY(pause);
        const auto restore = qScopeGuard([&] { call("settings.update", {{"paused", false}}); });
        QVERIFY(!call("settings.update", {{"paused", false}}).contains("error"));
        QTRY_COMPARE(pause->text(), QString("Pause AI actions"));
        pause->trigger();
        QTRY_COMPARE(pause->text(), QString("Resume AI actions"));
        QVERIFY(app->state().value("settings").toMap().value("paused").toBool());
        pause->trigger();
        QTRY_COMPARE(pause->text(), QString("Pause AI actions"));
    }

    void startupEntryWritesIsolatedPalMcDesktop() {
        const auto previous = qgetenv("XDG_CONFIG_HOME");
        const auto restore = qScopeGuard([&] {
            if (previous.isNull()) qunsetenv("XDG_CONFIG_HOME");
            else qputenv("XDG_CONFIG_HOME", previous);
        });
        const auto config = data.path() + "/login-config";
        qputenv("XDG_CONFIG_HOME", config.toUtf8());
        const auto root = data.path() + "/PAL \"quoted\" $cash %code back\\slash";
        QVERIFY(QFile::link(PAL_SOURCE_DIR, root));
        Controller instance(root);
        QVERIFY(instance.setAutostart(true));
        QVERIFY(instance.autostartEnabled());
        QFile entry(config + "/autostart/io.github.otectus.PALForMC.desktop");
        QVERIFY(entry.open(QIODevice::ReadOnly));
        const auto contents = entry.readAll();
        entry.close();
        QVERIFY(!QFile::exists(config + "/autostart/pal.desktop"));
        QVERIFY(!QFile::exists(config + "/autostart/cere.desktop"));
        QVERIFY(contents.contains("Name=PAL for Minecraft"));
        QVERIFY(contents.contains("Icon=pal-mc"));
        QVERIFY(contents.contains(R"(\\"quoted\\")"));
        QVERIFY(contents.contains(R"(\\$cash %%code back\\\\slash)"));
        QVERIFY(instance.setAutostart(false));
        QVERIFY(!instance.autostartEnabled());
    }

    void navigationAndSettingsSearch() {
        QVERIFY(item("tab_Chat"));
        click("tab_Desktop");
        QCOMPARE(window->contentItem()->childItems().first()->property("page").toInt(), 2);
        click("tab_Settings");
        auto *search = item("settingsSearch");
        auto *page = item("settingsPage");
        QVERIFY(search && page);
        const QStringList categories{"personality", "connections", "knowledge", "assistance", "scripts", "skills", "setups", "usage", "mobile", "telemetry", "themes", "appearance", "application"};
        for (const auto &id : categories) {
            QVERIFY2(item("settingsCategory_" + id), qPrintable(id));
        }
        QVERIFY(!item("settingsCategory_companion"));
        QVERIFY(!item("settingsCategory_voice"));
        QVERIFY(!item("settingsCategory_motion"));
        search->forceActiveFocus();
        search->setProperty("text", "minecraft");
        QTRY_VERIFY(item("settingsResult_0"));
        QTest::keyClick(window, Qt::Key_Return);
        QTRY_COMPARE(page->property("category").toString(), QString("application"));
        QTRY_VERIFY(item("minecraftEnabled"));
        click("tab_Sessions");
        click("tab_Chat");
    }

    void conversationAndWorkbenchDock() {
        window->resize(1360, 800);
        click("tab_Chat");
        const QString id = createSession("ollama", "Minecraft check", "fixture-chat:latest");
        QVERIFY(!id.isEmpty());
        app->select(id);
        QTRY_VERIFY(item("composer") && item("chatWorkbench"));
        if (!item("workbenchSide")) click("chatWorkbench");
        QTRY_VERIFY(item("workbenchSide") && item("workspaceFiles"));
        const auto checkHeader = [this] {
            auto *left = item("sidebarToggle");
            auto *right = item("chatWorkbench");
            QVERIFY(left && right);
            const auto a = left->mapToScene(left->boundingRect().center());
            const auto b = right->mapToScene(right->boundingRect().center());
            const auto *side = item("workbenchSide");
            const qreal edge = side ? side->mapToScene(QPointF()).x() : window->width();
            QCOMPARE(a.y(), b.y());
            QCOMPARE(a.x(), edge - b.x());
        };
        click("sidebarToggle");
        QTRY_VERIFY(item("workspaceShell")->property("rail").toBool());
        checkHeader();
        click("chatWorkbench");
        QTRY_VERIFY(!item("workbenchSide"));
        checkHeader();
        click("sidebarToggle");
        click("chatWorkbench");
        QTRY_VERIFY(item("workbenchSide") && item("workspaceFiles"));
        QVERIFY(!item("workbenchTab_research"));
        QVERIFY(!item("workbenchTab_canvas"));
        QVERIFY(!item("workbenchTab_notes"));
        QVERIFY(!item("workbenchTab_accounts"));
        const auto sent = call("session.send", {{"id", id}, {"text", "Where can I keep my project notes while we work?"}});
        QVERIFY2(!sent.contains("error"), qPrintable(sent.value("error").toString()));
        QTRY_VERIFY_WITH_TIMEOUT(([&] {
            for (const auto &entry : app->messages()) {
                const auto msg = entry.toMap();
                if (msg.value("role") == "assistant" && !msg.value("text").toString().isEmpty()) return true;
            }
            return false;
        })(), 8000);
        click("chatWorkbench");
        QTRY_VERIFY(!item("workbench") && item("composer"));
    }

    void cornerBubbleAppearsWhenPanelHiddenAndRestoresWorkspace() {
        // Wait for the earlier conversation to settle. A late success from it
        // must not be mistaken for the hidden turn in either bubble check.
        QTRY_VERIFY(app->selectedId().isEmpty() || app->session().value("status").toString() == "idle");
        for (const auto &entry : app->state().value("completions").toList())
            call("completion.dismiss", {{"id", entry.toMap().value("id")}});
        QTRY_VERIFY(app->state().value("completions").toList().isEmpty());
        app->closePanel();
        QTRY_VERIFY(!window->isVisible());
        const QString id = createSession("ollama", "Hidden turn", "fixture-chat:latest");
        QVERIFY(!id.isEmpty());
        const auto sent = call("session.send", {{"id", id}, {"text", "Quick hidden check"}});
        QVERIFY2(!sent.contains("error"), qPrintable(sent.value("error").toString()));
        openCornerCompletion(id, false);
    }

    void cornerBubbleDisplaysFailedTurnCardAndRestoresWorkspace() {
        for (const auto &entry : app->state().value("completions").toList()) {
            call("completion.dismiss", {{"id", entry.toMap().value("id")}});
        }
        app->closePanel();
        QTRY_VERIFY(!window->isVisible());
        const QString id = createSession("ollama", "Failed turn check", "fixture-chat:latest");
        QVERIFY(!id.isEmpty());
        call("session.send", {{"id", id}, {"text", "trigger-failed-turn"}});
        openCornerCompletion(id, true);
    }

    void setupAndDecisions() {
        window->resize(1280, 900);
        click("tab_Chat");
        auto *opener = item("sidebarNewSession");
        QVERIFY(opener);
        opener->forceActiveFocus(Qt::TabFocusReason);
        QTest::keyClick(window, Qt::Key_Space);
        QTRY_VERIFY(item("sessionProjectPath") && item("sessionTrust"));
        QVERIFY(!item("sessionTrust")->property("checked").toBool());
        QVERIFY(!item("sessionOpen")->isEnabled());
        item("sessionProjectPath")->setProperty("text", "relative/test");
        QVERIFY(!item("sessionOpen")->isEnabled());
        QTest::keyClick(window, Qt::Key_Escape);
        QTRY_VERIFY(!item("sessionProjectPath"));
        QTRY_VERIFY(opener->hasActiveFocus());
        click("sidebarNewSession");
        QTRY_VERIFY(item("sessionProjectPath"));
        item("sessionProjectPath")->setProperty("text", data.path());
        click("sessionTrust");
        QTRY_VERIFY(item("sessionOpen")->isEnabled());
        click("sessionOpen");
        QTRY_VERIFY(!item("sessionProjectPath") && item("composer"));
        const auto id = app->selectedId();
        QVERIFY(!id.isEmpty());
        const auto original = app->state().value("settings").toMap();
        for (QString decision : {"allow", "deny"}) {
            QVERIFY(!call("session.send", {{"id", id}, {"text", "Test a single command"}}).contains("error"));
            QTRY_VERIFY_WITH_TIMEOUT(!app->state().value("approvals").toList().isEmpty(), 10000);
            const auto approval = app->state().value("approvals").toList().first().toMap();
            const auto button = "approval_" + approval.value("id").toString() + "_" + decision;
            QTRY_VERIFY(item(button));
            click(button);
            QTRY_VERIFY(app->state().value("approvals").toList().isEmpty());
            QTRY_COMPARE(app->session().value("status").toString(), QString("idle"));
        }
        click("sidebarNewSession");
        QTRY_VERIFY(item("sessionTrust"));
        QVERIFY(!item("sessionTrust")->property("checked").toBool());
        QVERIFY(!item("saveDefaults")->property("checked").toBool());
        QTest::keyClick(window, Qt::Key_Escape);
        const auto settings = app->state().value("settings").toMap();
        for (QString key : {"categories", "bypassCliPermissions", "bypassComputerPermissions", "conversationDefaults"})
            QCOMPARE(settings.value(key), original.value(key));
    }

    void messageBubblesAndActivity() {
        const auto capture = [&](const QString &name) {
            const auto directory = qEnvironmentVariable("PAL_SCREENSHOTS_DIR");
            if (directory.isEmpty()) return;
            const auto path = directory + "/" + name + ".png";
            QVERIFY(QDir(directory).isAbsolute() && !QFile::exists(path));
            QTest::mouseMove(window, QPoint(window->width() - 2, 2));
            QTest::qWait(300);
            QVERIFY(window->grabWindow().save(path));
        };
        window->resize(1360, 860);
        click("tab_Chat");
        const auto id = call("session.create", {{"provider","codex"},{"cwd",data.path()},{"title","Client build"},{"trusted",true}}).value("id").toString();
        QVERIFY(!id.isEmpty());
        app->select(id);
        QTRY_VERIFY(item("composer") && item("composer")->isEnabled());
        QVERIFY(!call("session.send", {{"id",id},{"text","Check the client build and summarize the results."}}).contains("error"));
        QTRY_VERIFY_WITH_TIMEOUT(app->activityCount() >= 3 && app->session().value("status") == "idle", 10000);
        const auto user = app->messages().first().toMap().value("id").toString();
        const auto reply = app->messages().last().toMap().value("id").toString();
        for (const auto &key : {user, reply}) {
            QTRY_VERIFY(item("messageBubble_" + key) && item("messageBody_" + key));
            auto *avatar = item("messageAvatar_" + key);
            auto *tag = item("messageTag_" + key);
            QVERIFY(avatar && tag);
            QCOMPARE(avatar->width(), avatar->height());
            QCOMPARE(avatar->property("radius").toReal(), avatar->width() / 2);
            for (auto *surface : {avatar, tag}) {
                const auto fill = surface->property("color").value<QColor>();
                QVERIFY(fill.alpha() > 0 && fill.alpha() < 255 && fill.lightness() < 50);
            }
            const auto fill = item("messageBubble_" + key)->property("color").value<QColor>();
            if (key == user) QVERIFY(fill.green() > fill.blue() && fill.green() > fill.red() && fill.lightness() < 100);
            else QVERIFY(fill.lightness() > 220);
            QCOMPARE(item("messageBody_" + key)->property("color").value<QColor>(), QColor(key == user ? Qt::white : Qt::black));
        }
        QTRY_VERIFY(item("activityToggle") && item("activityCount"));
        QTRY_VERIFY(item("activityCount")->property("text").toString().contains(QString::number(app->activityCount())));
        QTRY_VERIFY(item("activityStatus") && item("activityStatus")->property("text") == "Complete");
        QVERIFY(item("activityToggle")->height() >= 36);
        QTRY_VERIFY_WITH_TIMEOUT(app->toast().isEmpty(), 10000);
        capture("bubbles");
        item("activityToggle")->forceActiveFocus(Qt::TabFocusReason);
        QTest::keyClick(window, Qt::Key_Space);
        QTRY_VERIFY(item("toolActivity") && item("toolActivity")->property("count").toInt() > 0);
        capture("activity-open");
        click("activitySearchToggle");
        QTRY_VERIFY(item("activitySearch"));
        item("activitySearch")->setProperty("text","gradlew");
        QTRY_COMPARE(item("toolActivity")->property("count").toInt(), 2);
        window->resize(720,520);
        QTRY_VERIFY(item("toolActivity")->height() >= 60);
        capture("activity-narrow");
        click("activityToggle");
        QTRY_VERIFY(!item("toolActivity"));
        QTRY_VERIFY(item("activityCount") && item("activityStatus"));
        QVERIFY(!item("activityCount")->property("truncated").toBool());
        capture("bubbles-narrow");
        window->resize(1360,860);
    }

    void deepslateSelectionsDraftsAndRestart() {
        window->resize(1360, 860);
        click("tab_Settings");
        click("settingsCategory_themes");
        click("theme_Deepslate");
        click("tab_Chat");
        const auto first = createSession("ollama","A long title to verify two line wrapping and selection without an idle badge","fixture-chat:latest");
        const auto second = createSession("ollama","Second session","fixture-chat:latest");
        QVERIFY(!first.isEmpty() && !second.isEmpty());
        app->select(first);
        QTRY_VERIFY(item("session_"+first));
        auto *shell = item("workspaceShell");
        QVERIFY(shell);
        QTRY_COMPARE(shell->property("sidebarWidth").toInt(),264);
        QVERIFY(item("tab_Chat")->property("primary").toBool());
        QVERIFY(item("session_"+first)->property("primary").toBool());
        QVERIFY(!item("session_"+second)->property("primary").toBool());
        QVERIFY(!item("sessionStatus_"+first)->property("text").toString().contains("idle"));
        QCOMPARE(item("sessionTitle_"+first)->property("maximumLineCount").toInt(),2);
        auto *toggle = item("sidebarToggle");
        QVERIFY(toggle && !toggle->property("primary").toBool());
        QCOMPARE(toggle->width(),32.);
        QVERIFY(toggle->property("help").toString().contains("Ctrl+B"));
        item("sidebarResize")->forceActiveFocus(Qt::TabFocusReason);
        QTest::keyClick(window, Qt::Key_Right);
        QTRY_COMPARE(shell->property("sidebarWidth").toInt(),288);
        QTest::keyClick(window,Qt::Key_B,Qt::ControlModifier);
        QTRY_COMPARE(shell->property("sidebarWidth").toInt(),60);
        QTRY_VERIFY(item("composer")->isEnabled());
        item("composer")->setProperty("text","Unsaved first turn");
        app->select(second);
        QTRY_VERIFY(item("composer")->isEnabled() && item("composer")->property("text").toString().isEmpty());
        item("composer")->setProperty("text","Separate second turn");
        app->select(first);
        QTRY_COMPARE(item("composer")->property("text").toString(),QString("Unsaved first turn"));
        QFile attachment(data.filePath("draft-context.txt"));
        QVERIFY(attachment.open(QFile::WriteOnly));
        attachment.write("This is a local draft.");
        attachment.close();
        app->attachImage(attachment.fileName());
        QTRY_VERIFY_WITH_TIMEOUT(!app->session().value("draftAttachments").toList().isEmpty(),8000);
        QTRY_COMPARE(app->session().value("draft").toString(),QString("Unsaved first turn"));
        QSettings saved(app->layoutSettingsUrl().toLocalFile(), QSettings::IniFormat);
        QTRY_VERIFY((saved.sync(),saved.value("navigation/collapsed").toBool()));
        QCOMPARE(saved.value("navigation/sidebarWidth").toInt(),288);
        app->closePanel();
        app.reset();
        app = std::make_unique<Controller>(PAL_SOURCE_DIR);
        app->start(false);
        QTRY_VERIFY_WITH_TIMEOUT(app->connected(),10000);
        restoreWorkspace();
        // The offscreen screen caps a restored window at 800 px, below the rail breakpoint.
        window->resize(1360,860);
        app->select(first);
        QTRY_VERIFY(item("workspaceShell") && item("composer"));
        QTRY_COMPARE(item("workspaceScene")->property("mode").toString(),QString("Solid"));
        QTRY_COMPARE(item("workspaceShell")->property("sidebarWidth").toInt(),60);
        click("sidebarToggle");
        QTRY_COMPARE(item("workspaceShell")->property("sidebarWidth").toInt(),288);
        QTRY_COMPARE(item("composer")->property("text").toString(),QString("Unsaved first turn"));
        QTRY_VERIFY(!app->session().value("draftAttachments").toList().isEmpty());
        item("sidebarResize")->forceActiveFocus(Qt::TabFocusReason);
        QTest::keyClick(window,Qt::Key_Home);
        QTRY_COMPARE(item("workspaceShell")->property("sidebarWidth").toInt(),264);
        app->select(second);
        QTRY_COMPARE(item("composer")->property("text").toString(),QString("Separate second turn"));
    }

    void appearanceAndReducedMotion() {
        const auto initial = app->state().value("settings").toMap();
        const auto restore = qScopeGuard([&] {
            call("settings.update",{{"reducedMotion",initial.value("reducedMotion")},{"quiet",initial.value("quiet")}});
        });
        QVERIFY(!call("settings.update",{{"reducedMotion",false},{"quiet",false}}).contains("error"));
        click("tab_Settings");
        click("settingsCategory_themes");
        click("theme_Original");
        click("settingsCategory_appearance");
        QTRY_VERIFY(item("backgroundStyle"));
        auto *scene = item("workspaceScene");
        QVERIFY(scene);
        auto *picker = item("backgroundStyle");
        picker->setProperty("currentIndex",3);
        QVERIFY(QMetaObject::invokeMethod(picker,"activated",Q_ARG(int,3)));
        QTRY_COMPARE(scene->property("mode").toString(),QString("Panorama"));
        QTRY_VERIFY(scene->property("panning").toBool());
        QSettings saved(app->layoutSettingsUrl().toLocalFile(), QSettings::IniFormat);
        QTRY_COMPARE((saved.sync(), saved.value("appearance/originalAtmosphere").toString()),QString("Panorama"));
        QVERIFY(!call("settings.update",{{"reducedMotion",true}}).contains("error"));
        QTRY_VERIFY(!scene->property("panning").toBool());
        click("appearanceReset");
        QTRY_COMPARE(scene->property("mode").toString(),QString("Landscape"));
        QTRY_COMPARE((saved.sync(), saved.value("appearance/originalAtmosphere").toString()),QString("Landscape"));
        click("tab_Chat");
    }

    void originalThemeSwitching() {
        window->resize(1360,860);
        const auto session = createSession("ollama", "Check the pressed session row and pin", "fixture-chat:latest");
        QVERIFY(!session.isEmpty());
        app->select(session);
        click("tab_Settings");
        QTRY_VERIFY(item("settingsSearch"));
        auto *search = item("settingsSearch");
        search->forceActiveFocus();
        search->setProperty("text","original");
        QTRY_VERIFY(item("settingsResult_0"));
        QTest::keyClick(window,Qt::Key_Return);
        QTRY_VERIFY(item("themePreset"));
        QCOMPARE(item("settingsPage")->property("category").toString(),QString("themes"));
        QCOMPARE(item("themePreset")->property("currentText").toString(),QString("Original"));
        click("theme_Deepslate");
        QCOMPARE(item("themePreset")->property("currentText").toString(),QString("Deepslate"));
        click("theme_Original");
        QTRY_COMPARE(item("themePreset")->property("currentText").toString(),QString("Original"));
        QTRY_COMPARE(item("workspaceScene")->property("mode").toString(),QString("Landscape"));
        click("tab_Chat");
        const auto textured = [this](const QString &name) {
            auto *control = item(name);
            auto *face = control ? control->property("background").value<QObject *>() : nullptr;
            return face && face->property("textured").toBool();
        };
        QTRY_VERIFY(textured("tab_Chat") && textured("session_" + session) && textured("sidebarToggle"));
        QTRY_VERIFY(item("pinSession") && !textured("pinSession"));
        click("pinSession");
        QTRY_VERIFY(app->session().value("pinned").toBool() && textured("pinSession"));
        click("pinSession");
        QTRY_VERIFY(!app->session().value("pinned").toBool() && !textured("pinSession"));
        QVERIFY(textured("session_" + session));
        QSettings saved(app->layoutSettingsUrl().toLocalFile(),QSettings::IniFormat);
        QTRY_COMPARE((saved.sync(),saved.value("appearance/preset").toString()),QString("Original"));
        app->closePanel();
        app.reset();
        app = std::make_unique<Controller>(PAL_SOURCE_DIR);
        app->start(false);
        QTRY_VERIFY_WITH_TIMEOUT(app->connected(),10000);
        restoreWorkspace();
        window->resize(1360,860);
        QTRY_VERIFY(item("workspaceScene"));
        QTRY_COMPARE(item("workspaceScene")->property("mode").toString(),QString("Landscape"));
        click("tab_Settings");
        click("settingsCategory_themes");
        QTRY_VERIFY(item("themePreset"));
        QCOMPARE(item("themePreset")->property("currentText").toString(),QString("Original"));
        click("settingsCategory_appearance");
        QTRY_COMPARE(item("typePreset")->property("currentText").toString(),QString("Classic"));
        click("settingsCategory_themes");
        click("theme_Classic");
        QTRY_COMPARE(item("themePreset")->property("currentText").toString(),QString("Classic"));
        QTRY_COMPARE(item("workspaceScene")->property("mode").toString(),QString("Solid"));
        click("themeReset");
        QTRY_COMPARE((saved.sync(),saved.value("appearance/preset").toString()),QString("Original"));
        click("settingsCategory_appearance");
        QTRY_COMPARE(item("typePreset")->property("currentText").toString(),QString("Classic"));
        click("tab_Chat");
    }

    void independentBypassIndicators() {
        const auto initial = app->state().value("settings").toMap();
        const auto restore = qScopeGuard([&] {
            call("settings.update",{{"bypassCliPermissions",initial.value("bypassCliPermissions")},{"bypassComputerPermissions",initial.value("bypassComputerPermissions")}});
        });
        for (auto size : {QSize(1360,820),QSize(720,520)}) {
            window->resize(size);
            for (int mask=0;mask<4;++mask) {
                const bool cli = mask & 1, computer = mask & 2;
                QVERIFY(!call("settings.update",{{"bypassCliPermissions",cli},{"bypassComputerPermissions",computer}}).contains("error"));
                QTRY_VERIFY(item("bypassCliPermissionsStatus") && item("bypassComputerPermissionsStatus"));
                QTRY_COMPARE(item("bypassCliPermissionsStatus")->property("text").toString(),cli ? "CLI bypass on" : "CLI bypass off");
                QTRY_COMPARE(item("bypassComputerPermissionsStatus")->property("text").toString(),computer ? "Computer bypass on" : "Computer bypass off");
            }
        }
        click("bypassComputerPermissionsStatus");
        QTRY_VERIFY(item("bypassComputerPermissions"));
        QVERIFY(app->state().value("settings").toMap().value("bypassComputerPermissions").toBool());
        window->resize(1360,820);
        click("tab_Chat");
    }

    void importStreamAndStop() {
        window->resize(1360,880);
        click("tab_Chat");
        if (!item("sidebarImport")) click("sidebarToggle");
        click("sidebarImport");
        click("historyCodex");
        click("historyEntry_0");
        QTRY_VERIFY(item("sessionTrust") && item("terminalHandoff"));
        QVERIFY(!item("sessionOpen")->isEnabled());
        click("sessionTrust");
        QVERIFY(!item("sessionOpen")->isEnabled());
        click("terminalHandoff");
        QTRY_VERIFY(item("sessionOpen")->isEnabled());
        click("sessionOpen");
        QTRY_COMPARE(app->session().value("nativeId").toString(),QString("fixture-import"));
        QTRY_VERIFY(item("composer") && item("composer")->isEnabled());
        item("composer")->setProperty("text","review-hold-stream");
        click("sendMessage");
        QTRY_VERIFY_WITH_TIMEOUT(item("stopMessage") && !app->messages().isEmpty() &&
            app->messages().last().toMap().value("text").toString().contains("Reply in progress"),10000);
        QTRY_VERIFY(item("activityStatus") && item("activityStatus")->property("text") == "Responding");
        click("stopMessage");
        QTRY_VERIFY_WITH_TIMEOUT(!item("stopMessage") && item("sendMessage"),10000);
    }

    void reviewedRecipeTurn() {
        window->resize(1360,900);
        const auto source = createSession("ollama","Recipe source","fixture-chat:latest");
        QVERIFY(!source.isEmpty());
        app->select(source);
        click("sidebarWorkflows");
        click("workflowTab1");
        QTRY_VERIFY(item("recipePicker") && item("recipePicker")->property("count").toInt()>0);
        auto *picker = item("recipePicker");
        const int count = picker->property("count").toInt();
        for (int i=0;i<count && !item("recipeInput_error");i++) {
            picker->setProperty("currentIndex",i);
            QVERIFY(QMetaObject::invokeMethod(picker,"activated",Q_ARG(int,i)));
            QTest::qWait(30);
        }
        QVERIFY(item("recipeInput_error"));
        item("recipeInput_error")->setProperty("text","Build failed during local verification");
        if (item("recipeInput_reproduce")) item("recipeInput_reproduce")->setProperty("text","Run the test task");
        click("prepareRecipe");
        QTRY_VERIFY(item("completeRecipePrompt"));
        const auto prompt = item("completeRecipePrompt")->property("text").toString();
        QVERIFY(prompt.contains("Build failed during local verification"));
        QCOMPARE(app->selectedId(),source);
        click("createRecipeDraft");
        QTRY_VERIFY(item("composer") && app->selectedId()!=source);
        QTRY_COMPARE(item("composer")->property("text").toString(),prompt);
        QVERIFY(app->messages().isEmpty());
        click("sendMessage");
        QTRY_VERIFY_WITH_TIMEOUT(app->messages().size()>=2 && app->session().value("status").toString()=="idle",10000);
        click("sidebarWorkflows");
        click("workflowTab2");
        QTRY_VERIFY(item("workflowResult_0"));
        click("tab_Chat");
    }

    void captureViews() {
        const QString directory = qEnvironmentVariable("PAL_SCREENSHOTS_DIR");
        if (directory.isEmpty()) QSKIP("Set PAL_SCREENSHOTS_DIR to a fresh absolute directory");
        QVERIFY(QDir(directory).isAbsolute());
        auto capture = [&](QString name) {
            QTest::mouseMove(window, QPoint(window->width() - 2, 2));
            QTest::qWait(280);
            const auto path = directory + "/" + name + ".png";
            QVERIFY(!QFile::exists(path));
            QVERIFY(window->grabWindow().save(path));
        };
        window->resize(1600, 1000);
        capture("01-welcome");
        for (const auto size : {QSize(1280,720), QSize(720,520)}) {
            window->resize(size);
            capture(QString("welcome-%1").arg(size.width()));
        }
        window->resize(1600, 1000);
        click("welcomeNewSession");
        QTRY_VERIFY(item("sessionProjectPath"));
        QTest::keyClick(window, Qt::Key_Escape);
        QTRY_VERIFY(!item("sessionProjectPath"));
        click("sidebarNewSession");
        QTRY_VERIFY(item("sessionProjectPath"));
        capture("empty-project");
        item("sessionProjectPath")->setProperty("text", data.path());
        capture("02-new-session");
        item("sessionProjectPath")->setProperty("text", data.filePath(QString("very-long-project-name/").repeated(10)));
        capture("long-project");
        item("sessionProjectPath")->setProperty("text", "relative/project");
        capture("invalid");
        QTest::keyClick(window, Qt::Key_Escape);
        QTRY_VERIFY(!item("sessionProjectPath"));
        for (const QString &name : {"Highlands", "Sunset Valley", "Lanterns"}) {
            const auto cwd = data.filePath(name);
            QVERIFY(QDir().mkpath(cwd));
            const auto created = call("session.create", {{"provider", "ollama"}, {"model", "fixture-chat:latest"}, {"title", name}, {"cwd", cwd}});
            QVERIFY2(created.contains("id"), qPrintable(created.value("error").toString()));
        }
        const QString id = createSession("ollama", "Build check", "fixture-chat:latest");
        QVERIFY(!id.isEmpty());
        app->select(id);
        QTRY_VERIFY(item("composer"));
        QVERIFY(!call("session.send", {{"id", id}, {"text", "How do I run the local tests?"}}).contains("error"));
        QTRY_VERIFY_WITH_TIMEOUT(app->messages().size() >= 2, 8000);
        QTest::qWait(300);
        QTRY_VERIFY_WITH_TIMEOUT(app->toast().isEmpty(), 10000);
        capture("03-conversation");
        const QString longTitle = "Investigate world generation and biome registration on the dedicated server";
        QVERIFY(!call("session.rename", {{"id", id}, {"title", longTitle}}).contains("error"));
        QTRY_COMPARE(app->session().value("title").toString(), longTitle);
        capture("selected");
        auto captureFocus = [&](const QString &name) {
            auto *toggle = item("sidebarToggle");
            QVERIFY(toggle);
            item("composer")->forceActiveFocus(Qt::MouseFocusReason);
            toggle->forceActiveFocus(Qt::TabFocusReason);
            QTRY_VERIFY(toggle->hasActiveFocus());
            QTRY_VERIFY(toggle->property("visualFocus").toBool());
            QTest::qWait(100);
            QVERIFY(window->grabWindow().save(directory + "/" + name + ".png"));
            item("composer")->forceActiveFocus(Qt::MouseFocusReason);
        };
        captureFocus("toggle-focus");
        window->resize(1024,520);
        capture("short");
        QVERIFY(scrollTo("sidebarImport"));
        capture("short-import");
        window->resize(1600,1000);
        click("sidebarToggle");
        capture("rail");
        captureFocus("rail-focus");
        click("sidebarToggle");
        click("chatWorkbench");
        capture("split");
        click("chatWorkbench");
        if (qEnvironmentVariableIsSet("PAL_SCREENSHOTS_SAMPLE")) return;
        const auto copyButton = "copyCodeFence_" + app->messages().last().toMap().value("id").toString() + "_0";
        QTRY_VERIFY(item(copyButton));
        click(copyButton);
        QCOMPARE(app->clipboardText(), QString("./gradlew test"));
        click("openCodeFence_" + app->messages().last().toMap().value("id").toString() + "_0");
        QTRY_VERIFY(item("codeViewerText"));
        capture("code-viewer");
        QTest::keyClick(window,Qt::Key_Escape);
        QTRY_VERIFY(!item("codeViewerText"));
        QVERIFY(!call("session.organize", {{"id", id}, {"pinned", true}}).contains("error"));
        item("composer")->setProperty("text", "Draft retained");
        click("tab_Sessions");
        QTRY_VERIFY_WITH_TIMEOUT(app->toast().isEmpty(), 10000);
        capture("04-sessions");
        click("sessionFilter_pinned");
        QTRY_COMPARE(item("sessionList")->property("count").toInt(), 1);
        capture("pinned");
        click("sessionFilter_all");
        QTRY_COMPARE(item("sessionList")->property("count").toInt(), 4);
        click("tab_Projects");
        capture("05-projects");
        click("projectSettings_0");
        capture("project-settings");
        QTest::keyClick(window, Qt::Key_Escape);
        click("tab_Desktop");
        capture("06-desktop");
        click("tab_Settings");
        capture("settings-default");
        click("settingsCategory_appearance");
        QTRY_VERIFY(item("typePreset"));
        capture("appearance");
        click("settingsCategory_themes");
        QTRY_VERIFY(item("themePreset"));
        capture("themes");
        const int presetCount = item("themePreset")->property("count").toInt();
        QVERIFY(presetCount>=10);
        for (int index=0;index<presetCount;++index) {
            auto *picker = item("themePreset");
            QVERIFY(picker);
            picker->setProperty("currentIndex",index);
            QVERIFY(QMetaObject::invokeMethod(picker,"activated",Q_ARG(int,index)));
            const auto theme = picker->property("currentText").toString();
            if (theme=="Original") capture("original-settings");
            click("tab_Chat");
            capture("theme-" + theme);
            if (theme=="Original") {
                click("sidebarToggle");
                capture("original-rail");
                click("sidebarToggle");
                window->resize(720,520);
                capture("original-compact");
                window->resize(1600,1000);
            }
            click("tab_Settings");
        }
        click("themeReset");
        click("settingsCategory_personality");
        capture("07-settings");
        click("sidebarWorkflows");
        QTRY_VERIFY(item("capsuleGoal") && item("capsuleGoal")->isEnabled());
        item("capsuleGoal")->setProperty("text", "Confirm a clean local build");
        item("capsuleDecisions")->setProperty("text", "Run the test task before packaging");
        item("capsuleNewTask")->setProperty("text", "Review the test report");
        click("capsuleAddTask");
        QTRY_VERIFY(item("capsuleTask_0"));
        capture("08-workflows");
        click("saveCapsule");
        QTRY_COMPARE(call("capsules.get", {{"sessionId", id}}).value("goal").toString(), QString("Confirm a clean local build"));
        click("tab_Chat");
        click("chatWorkbench");
        capture("workbench");
        for (QString tab : {"minecraft", "preview", "changes", "images", "runs", "terminal", "shelf", "files"}) {
            click("workbenchTab_" + tab);
            capture("workbench-" + tab);
        }
        click("chatWorkbench");
        click("shellPermissionCenter");
        capture("permissions");
        QTest::keyClick(window, Qt::Key_Escape);
        click("sidebarCommandPalette");
        capture("commands");
        QTest::keyClick(window, Qt::Key_Escape);
        for (const QSize size : {QSize(1920, 1140), QSize(1280, 720), QSize(720, 520)}) {
            window->resize(size);
            capture(QString("chat-%1").arg(size.width()));
            click("tab_Desktop");
            capture(QString("desktop-%1").arg(size.width()));
            click("tab_Chat");
        }
        window->resize(1600, 1000);
        click("tab_Chat");
        const auto codex = call("session.create", {{"provider", "codex"}, {"cwd", data.path()}, {"title", "CLI review"}, {"trusted", true}}).value("id").toString();
        QVERIFY(!codex.isEmpty());
        app->select(codex);
        QTRY_VERIFY(item("composer") && item("composer")->isEnabled());
        auto send = [&](QString text) {
            const auto result = call("session.send", {{"id", codex}, {"text", text}});
            QVERIFY2(!result.contains("error"), qPrintable(result.value("error").toString()));
        };
        send("completion-rich");
        QTRY_VERIFY_WITH_TIMEOUT(app->messages().size() >= 2 && app->session().value("status").toString() == "idle", 10000);
        capture("long");
        if (item("activityToggle")) {
            click("activityToggle");
            capture("activity");
            click("activityToggle");
        }
        send("multiple");
        QTRY_COMPARE_WITH_TIMEOUT(app->state().value("approvals").toList().size(), 2, 8000);
        capture("approval");
        for (const auto &entry : app->state().value("approvals").toList()) {
            const auto approval = entry.toMap();
            click("approval_" + approval.value("id").toString() + "_deny");
        }
        QTRY_COMPARE(app->session().value("status").toString(), QString("idle"));
        send("questions");
        QTRY_VERIFY(!app->state().value("approvals").toList().isEmpty());
        const auto question = app->state().value("approvals").toList().first().toMap().value("id").toString();
        const auto option = "question_" + question + "_checks_Build";
        QTRY_VERIFY(item(option));
        QVERIFY(scrollTo(option));
        capture("question");
        click(option);
        const auto context = "questionOther_" + question + "_context";
        QVERIFY(scrollTo(context));
        item(context)->forceActiveFocus();
        item(context)->setProperty("text", "Use the local fixtures.");
        click("approval_" + question + "_answer");
        QTRY_VERIFY(app->state().value("approvals").toList().isEmpty());
        app->select(id);
        QTRY_VERIFY(item("composer") && item("composer")->property("text").toString() == "Draft retained");
        click("tab_Desktop");
        click("desktopFilter_1");
        click("startTimer");
        QTRY_VERIFY(!app->state().value("timers").toList().isEmpty());
        call("timer.cancel", {{"id", app->state().value("timers").toList().first().toMap().value("id")}});
        click("tab_Chat");
        app->closePanel();
        app->togglePanel();
        QTRY_VERIFY((window = titled("PAL for Minecraft Panel")));
        window->resize(440, 860);
        QTRY_VERIFY(item("composer"));
        QTRY_VERIFY_WITH_TIMEOUT(app->toast().isEmpty(), 10000);
        capture("compact");
        click("tab_Settings");
        capture("compact-settings");
        click("tab_Projects");
        capture("compact-projects");
        click("tab_Sessions");
        capture("compact-sessions");
        click("tab_Chat");
        click("compactWorkbenchToggle");
        capture("compact-workbench");
        app->expand();
        QTRY_VERIFY((window = titled("PAL for Minecraft")));
        window->resize(1280, 720);
        QTRY_VERIFY(item("composer"));
        if (item("workbenchSide")) click("chatWorkbench");
        QTRY_VERIFY(item("composer") && item("composer")->property("text").toString() == "Draft retained");
        click("tab_Settings");
        for (QString category : {"personality", "connections", "knowledge", "assistance", "scripts", "skills", "setups", "usage", "telemetry", "application"}) {
            click("settingsCategory_" + category);
            capture("settings-" + category);
        }
        click("tab_Chat");
        for (const double scale : {1.25, 1.5, 1.0}) {
            QVERIFY(!call("settings.update", {{"interfaceScale", scale}}).contains("error"));
            QTRY_COMPARE(app->state().value("settings").toMap().value("interfaceScale").toDouble(), scale);
            capture(QString("interface-%1").arg(qRound(scale*100)));
        }
    }

    void sessionPageSurvivesConversation() {
        window->resize(1320,820);
        click("tab_Chat");
        QString oldest, newest;
        for (int index=0;index<65;++index) {
            newest=createSession("ollama",QString("Paging check %1").arg(index),"fixture-chat:latest");
            QVERIFY(!newest.isEmpty());
            if (!index) oldest=newest;
        }
        click("tab_Sessions");
        QTRY_VERIFY(item("sessionSearch"));
        item("sessionSearch")->setProperty("text","Paging check");
        auto *list=item("sessionList");
        QVERIFY(list);
        QTRY_COMPARE(list->property("count").toInt(),60);
        QTRY_VERIFY(item("sessionLoadMore"));
        QVERIFY(QMetaObject::invokeMethod(list,"positionViewAtEnd"));
        click("sessionLoadMore");
        QTRY_COMPARE(list->property("count").toInt(),65);
        QVERIFY(QMetaObject::invokeMethod(list,"positionViewAtEnd"));
        QTRY_VERIFY(item("session_"+oldest));
        const auto y = list->property("contentY").toDouble();
        QVERIFY(y > list->height());
        click("session_"+oldest);
        QTRY_COMPARE(app->selectedId(),oldest);
        QVERIFY(!call("session.rename",{{"id",newest},{"title","Paging check renamed"}}).contains("error"));
        click("tab_Sessions");
        QTRY_VERIFY(item("sessionList"));
        QTest::qWait(400);
        QCOMPARE(list->property("count").toInt(),65);
        QVERIFY(item("session_"+oldest));
        QVERIFY(qAbs(list->property("contentY").toDouble()-y)<2.);
        item("sessionSearch")->setProperty("text","");
        click("tab_Chat");
    }

    void cleanupTestCase() {
        app.reset();
        ollamaFixture.terminate();
        if (!ollamaFixture.waitForFinished(1500)) ollamaFixture.kill();
    }
};

QTEST_MAIN(UiCheck)
#include "ui.moc"
