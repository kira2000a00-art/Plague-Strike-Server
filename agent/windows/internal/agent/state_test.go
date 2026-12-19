package agent
import("os";"path/filepath";"testing")
func TestStateRoundTripAndCompletionBound(t *testing.T){p:=filepath.Join(t.TempDir(),"state.json");s:=State{Sequence:9,Generation:"generation"};for i:=0;i<510;i++{s.mark(string(rune(i+1)))};if len(s.Completed)!=500{t.Fatalf("journal size=%d",len(s.Completed))};if err:=saveState(p,s);err!=nil{t.Fatal(err)};got,err:=loadState(p);if err!=nil{t.Fatal(err)};if got.Sequence!=9||got.Generation!="generation"||len(got.Completed)!=500{t.Fatalf("roundtrip mismatch: %#v",got)}}
func TestLoadStateRejectsOversizedFile(t *testing.T){p:=filepath.Join(t.TempDir(),"state.json");if err:=os.WriteFile(p,make([]byte,128*1024+1),0600);err!=nil{t.Fatal(err)};if _,err:=loadState(p);err==nil{t.Fatal("expected size rejection")}}
