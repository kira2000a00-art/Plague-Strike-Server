import UIKit
import Network
import Foundation

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?
    private var server: PlagueStrikeServer?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {

        let label = UILabel()
        label.text = """
        PLAGUE-STRIKE SERVER

        TCP Port: 27015
        Status: Starting...
        """
        label.textAlignment = .center
        label.numberOfLines = 0
        label.font = .systemFont(ofSize: 20, weight: .bold)

        let controller = UIViewController()
        controller.view.backgroundColor = .black
        label.textColor = .green
        controller.view.addSubview(label)

        label.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: controller.view.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: controller.view.centerYAnchor)
        ])

        window = UIWindow(frame: UIScreen.main.bounds)
        window?.rootViewController = controller
        window?.makeKeyAndVisible()

        server = PlagueStrikeServer()
        server?.start()

        return true
    }
}

final class PlagueStrikeServer {

    private let port = NWEndpoint.Port(rawValue: 27015)!
    private let queue = DispatchQueue(label: "com.plaguestrike.server")
    private var listener: NWListener?

    func start() {
        do {
            let newListener = try NWListener(using: .tcp, on: port)

            newListener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    print("[SERVER] Running on TCP port 27015")

                case .failed(let error):
                    print("[SERVER] Failed: \(error)")

                case .cancelled:
                    print("[SERVER] Stopped")

                default:
                    print("[SERVER] State: \(state)")
                }
            }

            newListener.newConnectionHandler = { connection in
                self.handle(connection)
            }

            listener = newListener
            newListener.start(queue: queue)

        } catch {
            print("[SERVER] Could not start: \(error)")
        }
    }

    private func handle(_ connection: NWConnection) {
        print("[SERVER] New connection")

        connection.stateUpdateHandler = { state in
            switch state {
            case .ready:
                print("[SERVER] Client connected")

                let message = "Welcome to Plague-Strike Server!\n"

                connection.send(
                    content: message.data(using: .utf8),
                    completion: .contentProcessed { error in
                        if let error = error {
                            print("[SERVER] Send error: \(error)")
                        }
                    }
                )

                self.receive(from: connection)

            case .failed(let error):
                print("[SERVER] Connection failed: \(error)")
                connection.cancel()

            case .cancelled:
                print("[SERVER] Client disconnected")

            default:
                break
            }
        }

        connection.start(queue: queue)
    }

    private func receive(from connection: NWConnection) {
        connection.receive(
            minimumIncompleteLength: 1,
            maximumLength: 4096
        ) { data, _, isComplete, error in

            if let data = data, !data.isEmpty {
                let message = String(decoding: data, as: UTF8.self)
                print("[CLIENT] \(message)")
            }

            if let error = error {
                print("[SERVER] Receive error: \(error)")
                connection.cancel()
                return
            }

            if isComplete {
                connection.cancel()
                return
            }

            self.receive(from: connection)
        }
    }
}