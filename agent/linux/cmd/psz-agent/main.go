package main

import (
 "context"
 "flag"
 "fmt"
 "os"
 "os/signal"
 "syscall"

 "github.com/kira2000a00-art/Plague-Strike-Server/agent/linux/internal/agent"
)
func main(){
 path:=flag.String("config","/etc/psz-community-agent/config.json","Agent config file")\n checkConfig:=flag.Bool("check-config",false,"Validate config and exit without starting the Agent")
 flag.Parse()
 cfg,err:=agent.LoadConfig(*path);if err!=nil{fmt.Fprintln(os.Stderr,"configuration rejected:",err);os.Exit(2)}\n if *checkConfig{fmt.Fprintln(os.Stdout,"configuration valid");return}
 a,err:=agent.New(cfg);if err!=nil{fmt.Fprintln(os.Stderr,"Agent initialization failed:",err);os.Exit(2)}
 ctx,stop:=signal.NotifyContext(context.Background(),syscall.SIGINT,syscall.SIGTERM);defer stop()
 if err=a.Run(ctx);err!=nil{fmt.Fprintln(os.Stderr,"Agent stopped:",err);os.Exit(1)}
}
