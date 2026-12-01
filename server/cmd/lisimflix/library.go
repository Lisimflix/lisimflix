package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/Lisimflix/lisimflix/server/internal/library"
	"github.com/Lisimflix/lisimflix/server/internal/m1config"
	"github.com/Lisimflix/lisimflix/server/internal/probe"
	"github.com/Lisimflix/lisimflix/server/internal/storage"
)

// defaultFFprobe is where the image installs jellyfin-ffmpeg's ffprobe
// (LIB-1); LISIMFLIX_FFPROBE overrides it for runs outside the image.
const defaultFFprobe = "/usr/lib/jellyfin-ffmpeg/ffprobe"

// newProber returns the probe runner serve uses. Tests replace it.
var newProber = func() library.Prober {
	return probe.Runner{Path: orDefault(os.Getenv("LISIMFLIX_FFPROBE"), defaultFFprobe)}
}

// backfillSortKeys fills missing item sort keys before serve mounts the
// catalogue. Tests replace it to make it fail.
var backfillSortKeys = (*library.Store).BackfillSortKeys

// backfillVersions numbers versions placed before LIB-3 before serve mounts
// the catalogue or starts scanning. Tests replace it to make it fail.
var backfillVersions = (*library.Store).BackfillVersions

// libraryOptions are the scheduler's settings: the spec defaults. Tests
// shorten them.
var libraryOptions = library.SchedulerOptions{}

func orDefault(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// openForCLI loads the config and opens the database as serve does
// (migrations, with a snapshot first if the schema changes), for commands
// that manage libraries and import sources.
func openForCLI(ctx context.Context, cfgPath, dbPath, backups string) (m1config.Config, *storage.DB, error) {
	cfg, err := m1config.Load(cfgPath)
	if err != nil {
		return m1config.Config{}, nil, err
	}
	db, dir := storagePaths(cfgPath, dbPath, backups)
	d, err := openStorage(ctx, db, storage.SnapshotOptions{Dir: dir, AppVersion: version, ExtraFiles: []string{cfgPath}}, nil)
	return cfg, d, err
}

// cmdLibrary adds and lists libraries until the admin screens (LIB-2d)
// exist. A running server picks up a new library within a minute.
func cmdLibrary(args []string, stdout io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: lisimflix library add|list [flags]")
	}
	fl := flag.NewFlagSet("library "+args[0], flag.ContinueOnError)
	cfgPath := fl.String("config", "/config/m1.json", "config file")
	dbPath := fl.String("db", "", "SQLite database (default: lisimflix.db next to --config)")
	backups := fl.String("backups", "", "snapshot directory (default: backups/ next to --config)")
	name := fl.String("name", "", "library name (add)")
	typ := fl.String("type", "", "movies, tv or anime (add)")
	var folders []string
	fl.Func("folder", "folder inside the media root; repeat for more (add)", func(v string) error {
		folders = append(folders, v)
		return nil
	})
	if err := fl.Parse(args[1:]); err != nil {
		return err
	}
	ctx := context.Background()
	cfg, d, err := openForCLI(ctx, *cfgPath, *dbPath, *backups)
	if err != nil {
		return err
	}
	defer d.Close()
	st := library.NewStore(d)
	switch args[0] {
	case "add":
		media, err := os.OpenRoot(cfg.MediaRoot)
		if err != nil {
			return errors.New("open the media root failed")
		}
		defer media.Close()
		for _, f := range folders {
			rel := strings.TrimPrefix(f, "./")
			// A symlinked library folder would be scanned through its link but
			// could also be added a second time by its target's name. Every
			// part of the path is checked, not only the last (#140).
			parts := strings.Split(path.Clean(rel), "/")
			for i := range parts {
				p := strings.Join(parts[:i+1], "/")
				if info, err := media.Lstat(p); err == nil && info.Mode()&fs.ModeSymlink != 0 {
					if i == len(parts)-1 {
						return fmt.Errorf("folder %q is a symlink; add the folder it points to instead", f)
					}
					return fmt.Errorf("folder %q is inside %q, a symlink; add the folder it points to instead", f, p)
				}
			}
			if info, err := media.Stat(rel); err != nil || !info.IsDir() {
				return fmt.Errorf("folder %q isn't a folder inside the media root", f)
			}
		}
		lib, err := st.CreateLibrary(ctx, *name, *typ, folders)
		if err != nil {
			return err
		}
		fmt.Fprintf(stdout, "added %s (%s)\n", lib.ID, lib.Name)
		return nil
	case "list":
		libs, err := st.AllLibraries(ctx)
		if err != nil {
			return err
		}
		tw := tabwriter.NewWriter(stdout, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "LIBRARY\tNAME\tTYPE\tFOLDER\tSTATE\tLAST SCAN OK")
		for _, l := range libs {
			for _, r := range l.Roots {
				last := "never"
				if !r.LastOK.IsZero() {
					last = r.LastOK.Local().Format(time.DateTime)
				}
				state := r.State
				if r.Reason != "" {
					state += " (" + r.Reason + ")"
				}
				fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", l.ID, l.Name, l.Type, r.Path, state, last)
			}
		}
		return tw.Flush()
	}
	return fmt.Errorf("unknown library command %q", args[0])
}
