
import UIKit
import Network
import Foundation

final class TCPServer {

    private let port: NWEndpoint.Port = 27015
    private let queue = DispatchQueue(
        label: "com.plaguestrike.tcpserver",
        qos: .userInitiated
    )

    private var listener: NWListener?
    private var connections: [UUID: NWConnection] = [:]

    var onStatusChanged: ((String) -> Void)?

    func start() {
        guard listener == nil else {
            log("Server is already running")
            return
        }

        do {
            let parameters = NWParameters.tcp
            parameters.allowLocalEndpointReuse = true

            let newListener = try NWListener(
                using: parameters,
                on: port
            )

            newListener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    self?.log("SERVER STARTED")
                    self?.log("TCP PORT: 27015")
                    self?.notify("Running on port 27015")

                case .failed(let error):
                    self?.log("SERVER ERROR: \(error)")
                    self?.notify("Server error: \(error)")
                    self?.listener = nil

                case .cancelled:
                    self?.log("SERVER STOPPED")
                    self?.notify("Server stopped")

                case .setup:
                    self?.log("Server setup")

                case .waiting(let error):
                    self?.log("Waiting: \(error)")
                    self?.notify("Waiting for network")

                @unknown default:
                    self?.log("Unknown listener state")
                }
            }

            newListener.newConnectionHandler = { [weak self] connection in
                self?.accept(connection)
            }

            listener = newListener
            newListener.start(queue: queue)

            log("Starting TCP server...")

        } catch {
            log("Failed to create listener: \(error)")
            notify("Failed to start: \(error)")
        }
    }

    func stop() {
        listener?.cancel()
        listener = nil

        for connection in connections.values {
            connection.cancel()
        }

        connections.removeAll()
        notify("Server stopped")
    }

    private func accept(_ connection: NWConnection) {

        let id = UUID()
        connections[id] = connection

        log("NEW CLIENT: \(id.uuidString)")

        connection.stateUpdateHandler = { [weak self] state in

            switch state {

            case .ready:
                self?.log("CLIENT CONNECTED: \(id.uuidString)")

                let greeting = """
                PLAGUE-STRIKE SERVER
                Welcome!
                TCP PORT: 27015

                """

                self?.send(
                    greeting,
                    to: connection
                )

                self?.receive(
                    from: connection,
                    id: id
                )

            case .failed(let error):
                self?.log("CLIENT ERROR: \(error)")
                self?.removeConnection(id)

            case .cancelled:
                self?.log("CLIENT DISCONNECTED: \(id.uuidString)")
                self?.removeConnection(id)

            case .waiting(let error):
                self?.log("CLIENT WAITING: \(error)")

            default:
                break
            }
        }

        connection.start(queue: queue)
    }

    private func send(
        _ message: String,
        to connection: NWConnection
    ) {

        let data = Data(message.utf8)

        connection.send(
            content: data,
            completion: .contentProcessed { error in

                if let error = error {
                    self.log("SEND ERROR: \(error)")
                } else {
                    self.log("GREETING SENT")
                }
            }
        )
    }

    private func receive(
        from connection: NWConnection,
        id: UUID
    ) {

        connection.receive(
            minimumIncompleteLength: 1,
            maximumLength: 4096
        ) { [weak self] data, _, isComplete, error in

            guard let self = self else {
                return
            }

            if let data = data, !data.isEmpty {

                let message = String(
                    decoding: data,
                    as: UTF8.self
                )

                self.log(
                    "CLIENT \(id.uuidString): \(message)"
                )
            }

            if let error = error {
                self.log("RECEIVE ERROR: \(error)")
                self.removeConnection(id)
                return
            }

            if isComplete {
                self.log("CLIENT CLOSED CONNECTION")
                self.removeConnection(id)
                return
            }

            self.receive(
                from: connection,
                id: id
            )
        }
    }

    private func removeConnection(_ id: UUID) {
        connections.removeValue(forKey: id)
    }

    private func log(_ message: String) {
        let timestamp = ISO8601DateFormatter().string(
            from: Date()
        )

        print("[\(timestamp)] \(message)")
    }

    private func notify(_ message: String) {
        DispatchQueue.main.async { [weak self] in
            self?.onStatusChanged?(message)
        }
    }
}

// MARK: - Application

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    private let server = TCPServer()

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions:
        [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {

        let window = UIWindow(
            frame: UIScreen.main.bounds
        )

        let controller = UIViewController()
        controller.view.backgroundColor = .systemBackground

        let titleLabel = UILabel()
        titleLabel.text = "PLAGUE-STRIKE SERVER"
        titleLabel.font = .boldSystemFont(ofSize: 23)
        titleLabel.textAlignment = .center

        let statusLabel = UILabel()
        statusLabel.text = "Starting server..."
        statusLabel.font = .systemFont(ofSize: 16)
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 0

        let portLabel = UILabel()
        portLabel.text = "TCP PORT: 27015"
        portLabel.font = .monospacedSystemFont(
            ofSize: 17,
            weight: .medium
        )
        portLabel.textAlignment = .center

        let startButton = UIButton(
            type: .system
        )

        startButton.setTitle(
            "START SERVER",
            for: .normal
        )

        startButton.titleLabel?.font =
            .boldSystemFont(ofSize: 18)

        startButton.addAction(
            UIAction { [weak self] _ in
                self?.server.start()
            },
            for: .touchUpInside
        )

        let stopButton = UIButton(
            type: .system
        )

        stopButton.setTitle(
            "STOP SERVER",
            for: .normal
        )

        stopButton.titleLabel?.font =
            .boldSystemFont(ofSize: 18)

        stopButton.addAction(
            UIAction { [weak self] _ in
                self?.server.stop()
            },
            for: .touchUpInside
        )

        let stack = UIStackView(
            arrangedSubviews: [
                titleLabel,
                portLabel,
                statusLabel,
                startButton,
                stopButton
            ]
        )

        stack.axis = .vertical
        stack.spacing = 25
        stack.alignment = .fill
        stack.translatesAutoresizingMaskIntoConstraints = false

        controller.view.addSubview(stack)

        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(
                equalTo: controller.view.centerYAnchor
            ),

            stack.leadingAnchor.constraint(
                equalTo: controller.view.leadingAnchor,
                constant: 25
            ),

            stack.trailingAnchor.constraint(
                equalTo: controller.view.trailingAnchor,
                constant: -25
            )
        ])

        server.onStatusChanged = { message in
            statusLabel.text = message
        }

        window.rootViewController = controller
        window.makeKeyAndVisible()

        self.window = window

        server.start()

        return true
    }

    func applicationDidEnterBackground(
        _ application: UIApplication
    ) {
        print("[APP] Entered background")
        print("[APP] iOS may suspend the application")
    }

    func applicationWillEnterForeground(
        _ application: UIApplication
    ) {
        print("[APP] Returning to foreground")
    }

    func applicationWillTerminate(
        _ application: UIApplication
    ) {
        server.stop()
    }
}
