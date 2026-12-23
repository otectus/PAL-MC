#include "controller.h"
#include <QApplication>
#include <QCommandLineParser>
#include <QDir>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLocalSocket>
#include <QLockFile>
#include <QSocketNotifier>
#include <csignal>
#include <fcntl.h>
#include <unistd.h>

static int signalPipe[2] = {-1, -1};
static void stopSignal(int) {
    if (signalPipe[1] >= 0) {
        const char value = 1;
        const auto written = ::write(signalPipe[1], &value, 1);
        (void)written;
    }
}
static void expandSignal(int) {
    if (signalPipe[1] >= 0) {
        const char value = 2;
        const auto written = ::write(signalPipe[1], &value, 1);
        (void)written;
    }
}

static QString resolveRuntimeDir() {
    QString runtime = qEnvironmentVariable("PAL_MC_RUNTIME_DIR");
    if (runtime.isEmpty()) runtime = qEnvironmentVariable("PAL_RUNTIME_DIR");
    if (!runtime.isEmpty()) return QDir(runtime).absolutePath();
    const QString base = qEnvironmentVariable("XDG_RUNTIME_DIR");
    return (base.isEmpty() ? QDir::tempPath() + "/pal-mc-" + QString::number(::getuid()) : base) + "/pal-mc";
}

int main(int argc, char **argv) {
    qputenv("QT_QUICK_CONTROLS_STYLE", "Basic");
    QApplication app(argc, argv);
    if (::pipe2(signalPipe, O_NONBLOCK | O_CLOEXEC) != 0) {
        qCritical("Cannot initialize signal handling");
        return 1;
    }
    QSocketNotifier stopNotifier(signalPipe[0], QSocketNotifier::Read);
    Controller *active = nullptr;
    QObject::connect(&stopNotifier, &QSocketNotifier::activated, &app, [&app, &active] {
        char data[32];
        const auto received = ::read(signalPipe[0], data, sizeof(data));
        for (ssize_t i = 0; i < received; ++i) {
            if (data[i] == 1) {
                app.quit();
                return;
            }
        }
        if (received > 0 && active) active->showWorkspaceLocally();
    });
    std::signal(SIGTERM, stopSignal);
    std::signal(SIGINT, stopSignal);
    std::signal(SIGUSR1, expandSignal);

    app.setApplicationName("pal-mc");
    app.setApplicationDisplayName("PAL for Minecraft");
    app.setOrganizationName("PALForMC");
    app.setApplicationVersion(QStringLiteral(PAL_VERSION));
    app.setDesktopFileName("io.github.otectus.PALForMC");
    app.setQuitOnLastWindowClosed(false);

    QCommandLineParser parser;
    parser.setApplicationDescription("PAL for Minecraft — local Minecraft modding and modpack engineering workspace");
    parser.addHelpOption();
    parser.addVersionOption();
    parser.addOption({"show", "Open the workspace"});
    parser.addOption({"toggle", "Open or close the compact panel"});
    parser.addOption({"new-conversation", "Open conversation creation in a local folder", "directory"});
    parser.addOption({"root", "Application data directory", "directory"});
    parser.process(app);

    QString conversationFolder;
    if (parser.isSet("new-conversation")) {
        const QFileInfo folder(parser.value("new-conversation"));
        if (parser.isSet("toggle") || parser.value("new-conversation").isEmpty() || !folder.isDir()) {
            qCritical("--new-conversation requires an existing local folder and cannot be combined with --toggle.");
            return 1;
        }
        conversationFolder = folder.absoluteFilePath();
    }

    const QString runtime = resolveRuntimeDir();
    QDir().mkpath(runtime);
    if (!Controller::privateRuntime(runtime)) {
        qCritical("PAL for Minecraft runtime directory %s is not private to this user.", qPrintable(runtime));
        return 1;
    }

    QLockFile instance(runtime + "/ui.lock");
    instance.setStaleLockTime(0);
    if (!instance.tryLock(0)) {
        QLocalSocket client;
        client.connectToServer(runtime + "/broker.sock");
        const QString method = !conversationFolder.isEmpty() ? "ui.newConversation"
                             : parser.isSet("toggle")        ? "ui.toggle"
                                                             : "ui.expand";
        if (client.waitForConnected(1000) && Controller::trustedBroker(client.socketDescriptor(), ::getuid())) {
            const QJsonObject request{{"id", 1}, {"method", method}, {"params", QJsonObject{{"cwd", conversationFolder}}}};
            client.write(QJsonDocument(request).toJson(QJsonDocument::Compact) + '\n');
            client.waitForBytesWritten(1000);
            if (!conversationFolder.isEmpty()) {
                QByteArray response = client.readAll();
                while (!response.contains('\n') && client.waitForReadyRead(3000)) response += client.readAll();
                const auto reply = QJsonDocument::fromJson(response.split('\n').first()).object();
                if (!reply.value("result").toBool()) {
                    qCritical("Could not open conversation creation: %s",
                              qPrintable(reply.value("error").toObject().value("message").toString("PAL for Minecraft did not confirm the request.")));
                    return 1;
                }
            }
        } else {
            Controller::signalInterface(runtime, SIGUSR1);
            if (!conversationFolder.isEmpty()) {
                qCritical("PAL for Minecraft is reconnecting. Try opening the folder again once it is connected.");
                return 1;
            }
        }
        return 0;
    }

    QString root = parser.value("root");
    if (root.isEmpty()) root = qEnvironmentVariable("PAL_MC_ROOT");
    if (root.isEmpty()) root = qEnvironmentVariable("PAL_ROOT");
    if (root.isEmpty()) root = "/usr/share/pal-mc";
    if (!QFileInfo::exists(root + "/qml/Shell.qml")) root = PAL_SOURCE_DIR;

    QCoreApplication::addLibraryPath(QCoreApplication::applicationDirPath() + "/plugins");
    if (QDir(root + "/.local-deps/usr/lib/qt6/plugins").exists()) {
        QCoreApplication::addLibraryPath(root + "/.local-deps/usr/lib/qt6/plugins");
    }

    if (!QFileInfo::exists(root + "/assets/pal-mc-emblem.png") || !QFileInfo::exists(root + "/qml/Shell.qml")) {
        qCritical("PAL for Minecraft assets or QML files are missing under %s.", qPrintable(root));
        return 1;
    }

    Controller controller(root);
    active = &controller;
    controller.start(parser.isSet("show"), parser.isSet("toggle"), conversationFolder);
    return app.exec();
}
