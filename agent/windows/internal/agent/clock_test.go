package agent

import (
 "testing"
 "time"
)

func TestServerClockUsesMonotonicElapsedTime(t *testing.T) {
 received:=time.Now()
 anchor:=time.Date(2030,1,2,3,4,5,0,time.UTC)
 clock:=serverClock{serverTime:anchor,receivedAt:received}
 got,err:=clock.now(10*time.Second)
 if err!=nil { t.Fatal(err) }
 if !got.Equal(anchor.Add(time.Since(received))) { t.Fatalf("server clock = %s, want monotonic progression from %s",got,anchor) }
}

func TestServerClockRejectsMissingAndStaleAnchors(t *testing.T) {
 if _,err:=(serverClock{}).now(time.Minute);err==nil { t.Fatal("missing server time was accepted") }
 clock:=serverClock{serverTime:time.Now().UTC(),receivedAt:time.Now().Add(-time.Minute)}
 if _,err:=clock.now(10*time.Second);err==nil { t.Fatal("stale server time was accepted") }
}

func TestCommandExpiryUsesBackendTimeAndSafetyMargin(t *testing.T) {
 received:=time.Now()
 backendNow:=time.Date(2030,1,2,3,4,5,0,time.UTC)
 a:=&Agent{cfg:Config{HeartbeatSeconds:15},clock:serverClock{serverTime:backendNow,receivedAt:received}}
 expired,err:=a.commandExpired(backendNow.Add(time.Second))
 if err!=nil { t.Fatal(err) }
 if !expired { t.Fatal("command inside the two-second safety margin was not rejected") }
 expired,err=a.commandExpired(backendNow.Add(time.Minute))
 if err!=nil { t.Fatal(err) }
 if expired { t.Fatal("future command was incorrectly expired") }
}
